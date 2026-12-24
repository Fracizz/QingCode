import { spawn } from 'node:child_process'
import net from 'node:net'
import { staleServerNotice, parseEnsureResult, redactToken, type EnsureFlag, type EnsureResult } from './remoteCommands'
import { ServerClient, toFramedStream } from './serverClient'
import type { LocalLinkContext, TargetLink } from './types'

// 更新后首启要先等旧版 daemon 退出（最多 5s）再拉起新版（最多 25s），加上新安装的
// 可执行文件首次启动较慢（杀软扫描）。新版起不来时还要再拉起旧版（最多 25s）。
// 时限过短会误报"启动超时"且首连失败不重试。
const DEFAULT_ENSURE_TIMEOUT_MS = 90_000
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000

/** ensure 用 Electron 自带 Node 运行，stdout 只含一行 JSON（含 token，绝不写日志）。 */
export function runLocalEnsure(
  electronPath: string,
  serverScript: string,
  timeoutMs = DEFAULT_ENSURE_TIMEOUT_MS,
  options: { flag?: EnsureFlag; signal?: AbortSignal } = {},
): Promise<EnsureResult> {
  return new Promise((resolve, reject) => {
    const args = [serverScript, 'ensure']
    if (options.flag) args.push(options.flag)
    const child = spawn(electronPath, args, {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: options.signal,
    })
    let stdout = ''
    let stderr = ''
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      child.kill()
      reject(new Error('本机 daemon 启动超时'))
    }, timeoutMs)

    const fail = (message: string): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(new Error(message))
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 64 * 1024) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => fail(`本机 daemon 启动失败: ${redactToken(err.message)}`))
    child.on('close', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      const detail = redactToken(stderr)
      if (code !== 0) {
        reject(new Error(`本机 daemon 启动失败 (退出码 ${String(code)})${detail ? `: ${detail}` : ''}`))
        return
      }
      try {
        resolve(parseEnsureResult(stdout))
      } catch (err) {
        reject(new Error(err instanceof Error ? err.message : '本机 daemon 启动结果无效'))
      }
    })
  })
}

export function openEndpoint(endpoint: string, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: endpoint })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error('连接本机 daemon 超时'))
    }, timeoutMs)
    socket.once('connect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once('error', (err: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      reject(new Error(`连接本机 daemon 失败: ${redactToken(err.message)}`))
    })
  })
}

export async function connectLocalTarget(context: LocalLinkContext): Promise<TargetLink> {
  context.hooks.onState(
    context.forceReplace ? 'deploying' : 'connecting',
    context.forceReplace ? '强制更新本机 Server' : '启动本机 daemon',
  )
  const ensure = await runLocalEnsure(context.electronPath, context.serverScript, undefined, {
    signal: context.signal, flag: context.forceReplace ? '--force-replace' : '',
  })
  context.signal?.throwIfAborted()
  // endpoint 由 ensure 直接给出，不在 backend 复制命名管道规则。
  const socket = await openEndpoint(ensure.endpoint)
  try {
    const server = await ServerClient.connect({
      stream: toFramedStream(socket),
      token: ensure.token,
      clientVersion: context.appVersion,
      requestTimeoutMs: 60_000,
      handlers: {
        onEvent: context.hooks.onEvent,
        onCodexRecv: context.hooks.onCodexRecv,
        onClose: context.hooks.onClose,
      },
    })
    return {
      server: { pid: server.pid, version: server.serverVersion, ...(server.builtAt !== undefined ? { builtAt: server.builtAt } : {}) },
      ...(ensure.stale && ensure.version === server.serverVersion ? {
        notice: staleServerNotice(ensure),
        ...(ensure.upgradeFailed ? {} : { retryUpgrade: async (signal: AbortSignal) => {
          signal.throwIfAborted()
          const updated = await runLocalEnsure(context.electronPath, context.serverScript, undefined, {
            signal, flag: '--replace',
          })
          return updated.version !== ensure.version && !updated.stale
        } }),
      } : {}),
      request: (method, params, timeoutMs) => server.request(method, params, timeoutMs),
      codexSend: (msg, agent) => server.codexSend(msg, agent),
      close: () => {
        server.close()
        socket.destroy()
      },
    }
  } catch (err) {
    socket.destroy()
    throw err
  }
}
