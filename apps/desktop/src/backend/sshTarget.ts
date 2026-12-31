import type { Client, ClientChannel } from 'ssh2'
import type { TargetProbe } from '../shared/backendApi'
import { parseEnsureResult, parseJsonLine, runningServerCommands, redactToken, staleServerNotice } from './remoteCommands'
import { ServerClient, toFramedStream } from './serverClient'
import { deployServer, ENSURE_TIMEOUT_MS, probeRemote, probeRemoteRuntime, type Deployed } from './sshDeployment'
import { sshPreviewListener } from './sshPreview'
import { dialTarget, execChecked, openConnectChannel, openStreamLocal } from './sshTransport'
import type { RemoteServerCommand, SshLinkContext, SshRemoteContext, SshTestContext, TargetLink } from './types'

/**
 * 优先用 OpenSSH streamlocal 转发直连远端 daemon 的 unix socket（参考 Orca：先转发、被拒再走 exec bridge），
 * 省掉每条连接一个 `connect --stdio` Node 进程；sshd 禁用转发（AllowStreamLocalForwarding no）时回退 exec。
 */
async function openServerChannel(client: Client, deployed: Pick<Deployed, 'posix' | 'ensure' | 'connectCommand'>): Promise<{ channel: ClientChannel; via: 'streamlocal' | 'exec' }> {
  if (deployed.posix && deployed.ensure.endpoint.startsWith('/')) {
    try {
      return { channel: await openStreamLocal(client, deployed.ensure.endpoint), via: 'streamlocal' }
    } catch {
      // 转发被拒不是错误，回退 exec bridge。
    }
  }
  return { channel: await openConnectChannel(client, deployed.connectCommand), via: 'exec' }
}

/**
 * 经 SSH 部署并执行若干 server 子命令（如 direct enable / grant），返回每条命令输出的 JSON。
 * 输出可能含连接码/token：只返回给调用方，不写日志，失败信息只引用 stderr。
 */
export async function runRemoteServerCommands(
  context: SshRemoteContext,
  commands: readonly RemoteServerCommand[]
): Promise<Array<Record<string, unknown>>> {
  const { client, stopVerifying } = await dialTarget(context)
  client.on('error', () => undefined)
  try {
    const deployed = await deployServer(client, (detail) => context.onState?.(detail), context.resourcesPath, context.userData)
    const results: Array<Record<string, unknown>> = []
    for (const command of commands) {
      const args = typeof command === 'function' ? command(results.at(-1)) : command
      if (args === null) continue
      const result = await execChecked(client, deployed.serverCommand(args), ENSURE_TIMEOUT_MS)
      results.push(parseJsonLine(result.stdout))
    }
    return results
  } finally {
    stopVerifying()
    try {
      client.end()
    } catch {
      // 连接可能已经断开。
    }
  }
}

/** 只验证认证与远端环境，不部署、不启动任何远端进程。 */
export async function testSshTarget(context: SshTestContext): Promise<TargetProbe> {
  const { client, stopVerifying } = await dialTarget(context)
  try {
    const { probe, bundled } = await probeRemoteRuntime(client, context.resourcesPath)
    return { os: probe.os, nodeVersion: bundled ? `专用 ${bundled.version}（连接时自动准备）` : probe.nodeVersion }
  } finally {
    stopVerifying()
    client.end()
  }
}

export async function connectSshTarget(context: SshLinkContext): Promise<TargetLink> {
  const { target, hooks, signal } = context
  hooks.onState('connecting', `连接 ${target.host}:${target.port}`)
  const { client, stopVerifying } = await dialTarget(context, signal)
  let closed = false
  let userClosed = false
  let replacing = false
  let channelStderr = ''
  const closeClient = (): void => {
    // 旧 daemon 退出会关闭数据通道；同一连接上的 ensure 仍需启动新版。
    if (replacing) return
    try {
      client.end()
    } catch {
      // SSH 连接可能已经断开。
    }
  }
  // 握手前就要有 error 监听：部署期间 SSH 断开时不能让未处理的 error 事件打挂 backend。
  const finish = (err?: Error): void => {
    if (closed) return
    closed = true
    stopVerifying()
    if (!userClosed) closeClient()
    hooks.onClose(err ?? (channelStderr ? new Error(redactToken(channelStderr)) : undefined))
  }
  client.on('error', (err: Error) => finish(err))
  client.on('close', () => finish(new Error('SSH 连接已断开')))
  const abort = () => { client.destroy() }
  signal?.addEventListener('abort', abort, { once: true })

  try {
    signal?.throwIfAborted()
    const flag = context.forceReplace ? '--force-replace' : context.replaceWhenIdle ? '--replace' : ''
    const connect = async (entry: Pick<Deployed, 'posix' | 'ensure' | 'connectCommand'>, fast: boolean) => {
      const { channel, via } = await openServerChannel(client, entry)
      hooks.onState('connecting', via === 'streamlocal' ? 'SSH 转发连接 daemon' : 'SSH 通道连接 daemon')
      let active = false
      let ended = false
      channel.stderr.on('data', (chunk: Buffer) => {
        if (!fast && channelStderr.length < 4096) channelStderr += chunk.toString('utf8')
      })
      try {
        const server = await ServerClient.connect({
          stream: toFramedStream(channel),
          token: entry.ensure.token,
          clientVersion: context.appVersion,
          ...(fast ? { handshakeTimeoutMs: 2500 } : {}),
          requestTimeoutMs: 60_000,
          compress: true,
          handlers: {
            onEvent: hooks.onEvent,
            onCodexRecv: hooks.onCodexRecv,
            onClose: (err) => {
              ended = true
              if (active) finish(err)
            },
            onReceiving: hooks.onReceiving,
          },
        })
        signal?.throwIfAborted()
        if (ended || closed) throw new Error('SSH 连接已断开')
        active = true
        return { channel, server }
      } catch (error) {
        channel.close()
        throw error
      }
    }
    const reuse = async () => {
      if (!context.preferRunning || flag) return
      try {
        const probe = await probeRemote(client, signal)
        if (!probe.nodePath) return
        const commands = runningServerCommands(probe)
        const result = await execChecked(client, commands.probe, 4000, signal)
        const ensure = parseEnsureResult(result.stdout)
        return await connect({ posix: probe.os !== 'Windows', ensure, connectCommand: commands.bridge }, true)
      } catch {
        signal?.throwIfAborted()
        // Stale records and incompatible handshakes fall through to normal deployment.
      }
    }
    const live = await reuse()
    const deployed = live ? undefined : await deployServer(client, (detail) => hooks.onState('deploying', detail),
      context.resourcesPath, context.userData, flag, signal)
    signal?.throwIfAborted()
    const { channel, server } = live ?? await connect(deployed!, false)
    const upgrade = (candidate: Deployed): Pick<TargetLink, 'notice' | 'retryUpgrade'> => {
      const { ensure } = candidate
      if (!ensure.stale || ensure.version !== server.serverVersion || ensure.pid !== server.pid) return {}
      const notice = staleServerNotice(ensure)
      if (ensure.upgradeFailed) return { notice }
      return { notice, retryUpgrade: async (upgradeSignal) => {
        upgradeSignal.throwIfAborted()
        replacing = true
        try {
          const retry = await execChecked(client, candidate.idleReplaceCommand, ENSURE_TIMEOUT_MS, upgradeSignal)
          const result = parseEnsureResult(retry.stdout)
          return result.version !== ensure.version && !result.stale
        } finally {
          replacing = false
          if (closed || userClosed) closeClient()
        }
      } }
    }
    return {
      server: { pid: server.pid, version: server.serverVersion, ...(server.builtAt !== undefined ? { builtAt: server.builtAt } : {}) },
      ...(deployed ? upgrade(deployed) : {
        prepareUpgrade: async (upgradeSignal: AbortSignal) => upgrade(await deployServer(client, () => {},
          context.resourcesPath, context.userData, '', upgradeSignal)),
      }),
      request: (method, params, timeoutMs) => server.request(method, params, timeoutMs),
      openBrowserPreview: sshPreviewListener(client),
      codexSend: (msg, agent) => server.codexSend(msg, agent),
      close: () => {
        userClosed = true
        server.close()
        try {
          channel.close()
        } catch {
          // 通道可能已随 server 客户端关闭。
        }
        closeClient()
      },
    }
  } catch (err) {
    stopVerifying()
    closed = true
    try {
      if (signal?.aborted) client.destroy()
      else client.end()
    } catch {
      // 连接可能已经断开。
    }
    throw err
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}
