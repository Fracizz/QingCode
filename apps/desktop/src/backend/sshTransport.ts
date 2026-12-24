import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import net from 'node:net'
import { pipeline } from 'node:stream/promises'
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2'
import { fingerprintFromKey } from './hostKeys'
import { redactToken } from './remoteCommands'
import type { SshLinkContext, SshTestContext, TargetCredentials } from './types'

const READY_TIMEOUT_MS = 45_000
// 等待用户确认主机指纹的时间不计入握手超时；ssh2 自带的 readyTimeout 只作兜底上限。
const HOST_KEY_PROMPT_MAX_MS = 5 * 60_000
const KEEPALIVE_INTERVAL_MS = 15_000
/** 连接上完全没有数据流动超过该时间，才判定已断开。 */
const KEEPALIVE_DEAD_MS = 60_000
const EXEC_TIMEOUT_MS = 30_000
/** ssh2 默认每块 32 KB，超过部分服务端的单次写入上限时会拆开，后半段全排到队尾，进度要等传完才更新。 */
const UPLOAD_CHUNK_BYTES = 30 * 1024
const MAX_EXEC_OUTPUT = 1024 * 1024

interface ExecResult {
  code: number | null
  stdout: string
  stderr: string
}

const WINDOWS_AGENT_PIPE = '\\\\.\\pipe\\openssh-ssh-agent'

function decorateSshError(err: Error, agent: boolean): Error {
  const { level, code } = err as NodeJS.ErrnoException & { level?: string }
  const detail = redactToken(err.message)
  if (level === 'client-timeout' || detail === 'Timed out while waiting for handshake') {
    return new Error('SSH 握手超时，请检查主机是否在线、网络是否可达')
  }
  if (detail === 'Host denied (verification failed)') return new Error('SSH 主机指纹未通过验证，请手动连接并核对指纹')
  if (code === 'ECONNREFUSED') return new Error('SSH 连接被拒绝，请检查远程主机的 SSH 服务和端口')
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new Error('无法解析 SSH 主机名，请检查主机地址和 DNS')
  if (level === 'client-authentication' || /authentication/i.test(detail)) {
    const hint = agent
      ? `；请确认 ssh-agent 已运行（Windows 管道 ${WINDOWS_AGENT_PIPE}）`
      : '；请检查密码、私钥文件与口令'
    return new Error(`SSH 认证失败${hint}：${detail}`)
  }
  return new Error(`SSH 连接失败：${detail}`)
}

async function buildAuthConfig(
  target: SshLinkContext['target'],
  credentials: TargetCredentials
): Promise<{ config: Partial<ConnectConfig>; agent: boolean }> {
  switch (target.auth.kind) {
    case 'password': {
      if (!credentials.password) throw new Error('缺少 SSH 密码')
      return { config: { password: credentials.password }, agent: false }
    }
    case 'key': {
      let key: Buffer
      try {
        key = await readFile(target.auth.keyPath)
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause)
        throw new Error(`无法读取 SSH 私钥文件：${detail}`)
      }
      return {
        config: {
          privateKey: key,
          ...(credentials.passphrase ? { passphrase: credentials.passphrase } : {}),
        },
        agent: false,
      }
    }
    case 'agent': {
      const pipe = process.platform === 'win32'
        ? WINDOWS_AGENT_PIPE
        : (process.env['SSH_AUTH_SOCK'] ?? '')
      if (!pipe) throw new Error('未找到 ssh-agent（SSH_AUTH_SOCK 未设置）')
      return { config: { agent: pipe }, agent: true }
    }
  }
}

function openSshClient(config: ConnectConfig, isPaused: () => boolean, signal?: AbortSignal): Promise<Client> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const client = new Client()
    let settled = false
    // 自己计握手时间：指纹确认弹窗期间暂停计时。
    let elapsed = 0
    const watchdog = setInterval(() => {
      if (!isPaused()) elapsed += 500
      if (elapsed >= READY_TIMEOUT_MS) onError(new Error('Timed out while waiting for handshake'))
    }, 500)
    const onReady = (): void => {
      if (settled) return
      settled = true
      detach()
      resolve(client)
    }
    const onError = (err: Error): void => {
      if (settled) return
      settled = true
      detach()
      try {
        client.end()
      } catch {
        // 连接已经判定失败。
      }
      reject(decorateSshError(err, typeof config.agent === 'string'))
    }
    const onClose = (): void => {
      if (settled) return
      settled = true
      detach()
      reject(new Error('SSH 连接已关闭'))
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      detach()
      client.destroy()
      reject(signal?.reason)
    }
    const detach = (): void => {
      clearInterval(watchdog)
      signal?.removeEventListener('abort', onAbort)
      client.removeListener('ready', onReady)
      client.removeListener('error', onError)
      client.removeListener('close', onClose)
    }
    // ssh2 在首个 error 之后仍可能再抛（如认证失败后紧跟 ECONNRESET）；没有监听器会直接打挂整个 backend。
    client.on('error', () => undefined)
    client.on('ready', onReady)
    client.on('error', onError)
    client.on('close', onClose)
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      client.connect(config)
    } catch (err) {
      detach()
      reject(err)
    }
  })
}

export function execCommand(client: Client, command: string, timeoutMs = EXEC_TIMEOUT_MS, signal?: AbortSignal): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    let stdout = ''
    let stderr = ''
    let exitCode: number | null = null
    let settled = false
    let activeChannel: ClientChannel | undefined
    const finish = () => {
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
    const fail = (err: unknown) => {
      if (settled) return
      finish()
      try {
        activeChannel?.close()
      } catch {
        // 通道可能已经关闭。
      }
      reject(err)
    }
    const abort = () => fail(signal?.reason)
    const timer = setTimeout(() => fail(new Error('远端命令执行超时')), timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    client.exec(command, (err, channel) => {
      if (err) {
        fail(new Error(`远端命令执行失败：${redactToken(err.message)}`))
        return
      }
      channel.on('error', (cause: Error) => fail(new Error(`远端命令通道异常：${redactToken(cause.message)}`)))
      if (settled) {
        channel.close()
        return
      }
      activeChannel = channel

      channel.on('data', (chunk: Buffer) => {
        if (stdout.length < MAX_EXEC_OUTPUT) stdout += chunk.toString('utf8')
      })
      channel.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_EXEC_OUTPUT) stderr += chunk.toString('utf8')
      })
      channel.on('exit', (code: unknown) => {
        if (typeof code === 'number') exitCode = code
      })
      channel.on('close', () => {
        if (settled) return
        finish()
        resolve({ code: exitCode, stdout, stderr })
      })
    })
  })
}

export async function uploadSshNodeFile(client: Client, localPath: string, remotePath: string, signal: AbortSignal): Promise<void> {
  const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
    signal.throwIfAborted()
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    client.sftp((err, channel) => {
      signal.removeEventListener('abort', abort)
      if (err) reject(err)
      else if (signal.aborted) channel.end()
      else resolve(channel)
    })
  })
  try {
    signal.throwIfAborted()
    const destination = sftp.createWriteStream(remotePath, { mode: 0o600 })
    // 等远端确认关闭文件句柄，随后再校验或移动文件。
    await Promise.all([
      once(destination, 'close', { signal }),
      pipeline(createReadStream(localPath), destination, { signal }),
    ])
  } finally {
    if (signal.aborted) {
      // Windows 需先释放远端文件句柄，后续 SSH 命令才能删除临时文件。
      const closed = once(sftp, 'close', { signal: AbortSignal.timeout(2000) }).catch(() => undefined)
      sftp.end()
      await closed
    } else {
      sftp.end()
    }
  }
}

export async function execChecked(client: Client, command: string, timeoutMs?: number, signal?: AbortSignal): Promise<ExecResult> {
  const result = await execCommand(client, command, timeoutMs, signal)
  // stdout 可能含 ensure 的 token，失败信息只引用 stderr。
  if (result.code !== 0) {
    const detail = redactToken(result.stderr)
    throw new Error(`远端命令失败（退出码 ${String(result.code)}）${detail ? `：${detail}` : ''}`)
  }
  return result
}

export function sftpUpload(
  client: Client, localPath: string, remotePath: string, label = '上传 server 失败',
  onProgress?: (sent: number, total: number) => void,
): Promise<void> {
  return new Promise((settle, fail) => {
    const cleanup = () => {
      client.removeListener('error', disconnected)
      client.removeListener('close', disconnected)
    }
    const resolve = () => { cleanup(); settle() }
    const reject = (cause: Error) => { cleanup(); fail(cause) }
    // 连接断开后 fastPut 可能不再回调，由连接事件结束等待。
    const disconnected = (cause?: Error) => reject(new Error(`${label}：${redactToken(cause?.message ?? 'SSH 连接已断开')}`))
    client.on('error', disconnected)
    client.on('close', disconnected)
    client.sftp((err, sftp) => {
      if (err) {
        reject(new Error(`打开 SFTP 失败：${redactToken(err.message)}`))
        return
      }
      sftp.fastPut(localPath, remotePath, {
        chunkSize: UPLOAD_CHUNK_BYTES, step: (sent, _chunk, total) => onProgress?.(sent, total),
      }, (cause) => {
        try {
          ;(sftp as unknown as { end(): void }).end()
        } catch {
          // SFTP 通道关闭失败不影响后续 mv。
        }
        if (cause) reject(new Error(`${label}：${redactToken(cause.message)}`))
        else resolve()
      })
    })
  })
}

export function openStreamLocal(client: Client, socketPath: string): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    client.openssh_forwardOutStreamLocal(socketPath, (err, channel) => {
      if (err) reject(err)
      else resolve(channel)
    })
  })
}

export function openConnectChannel(client: Client, command: string): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    client.exec(command, (err, channel) => {
      if (err) reject(new Error(`启动 connect --stdio 失败：${redactToken(err.message)}`))
      else resolve(channel)
    })
  })
}

/**
 * ssh2 自带的保活只数未答复的探测包。大文件上传会把探测包堵在发送队列里，慢网下超过一分钟就误判断线，
 * 所以改为看连接上有没有数据流动：收到字节，或积压的数据仍在被对端接收，都算连接正常。
 */
export function watchLiveness(
  socket: Pick<net.Socket, 'bytesRead' | 'bytesWritten' | 'writableLength' | 'destroy' | 'once'>,
  intervalMs = KEEPALIVE_INTERVAL_MS, deadMs = KEEPALIVE_DEAD_MS,
): void {
  let read = socket.bytesRead
  let flushed = 0
  let aliveAt = Date.now()
  const timer = setInterval(() => {
    const sent = socket.bytesWritten - socket.writableLength
    if (socket.bytesRead !== read || (socket.writableLength > 0 && sent > flushed)) aliveAt = Date.now()
    read = socket.bytesRead
    flushed = sent
    if (Date.now() - aliveAt >= deadMs) socket.destroy(new Error('Keepalive timeout'))
  }, intervalMs)
  timer.unref()
  socket.once('close', () => clearInterval(timer))
}

/** 建立到目标机的 SSH 连接（认证 + 主机指纹确认），连接测试与正式连接共用。 */
export async function dialTarget(context: SshTestContext, signal?: AbortSignal, interactive = true): Promise<{ client: Client; stopVerifying: () => void }> {
  const { target, gate } = context
  signal?.throwIfAborted()
  const auth = await buildAuthConfig(target, context.credentials)
  // 握手超时后 ssh2 会销毁 Client；迟到的指纹确认不能再回调已失效的 verify。
  let verifyingClient = true
  let promptPending = false
  const sock = net.connect({ host: target.host, port: target.port })
  // ssh2 会上报连接错误；这里只避免它接管前的错误无人监听。
  sock.on('error', () => undefined)
  const config: ConnectConfig = {
    sock,
    host: target.host,
    port: target.port,
    username: target.username,
    readyTimeout: READY_TIMEOUT_MS + HOST_KEY_PROMPT_MAX_MS,
    keepaliveInterval: KEEPALIVE_INTERVAL_MS,
    // 只借它定期发探测包，是否断线由 watchLiveness 判断。
    keepaliveCountMax: Number.MAX_SAFE_INTEGER,
    hostVerifier: (key: Buffer, verify: (valid: boolean) => void) => {
      const decide = (accepted: boolean): void => {
        if (!verifyingClient || signal?.aborted) return
        try {
          verify(accepted)
        } catch {
          // 连接已判定失败，回调不再有意义。
        }
      }
      promptPending = true
      void gate
        .verify(target.host, target.port, fingerprintFromKey(key), interactive)
        .then(decide)
        .catch(() => decide(false))
        .finally(() => {
          promptPending = false
        })
    },
    ...auth.config,
  }

  try {
    const client = await openSshClient(config, () => promptPending, signal)
    watchLiveness(sock)
    return { client, stopVerifying: () => { verifyingClient = false } }
  } catch (err) {
    verifyingClient = false
    sock.destroy()
    throw err
  }
}
