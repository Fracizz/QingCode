import type { DirectTarget, SshTarget } from '../shared/backendApi'
import { redactToken } from './remoteCommands'
import type { DirectLinkContext, LinkFactory, SshLinkContext, TargetLink } from './types'

// SSH 目标已开启直连加速时，非启动恢复只短暂尝试直连，随后回退 SSH。
const DIRECT_FALLBACK_TIMEOUT_MS = 5_000
// 给已有直连预留 TLS 连接和 daemon 握手的时间。
const STARTUP_SSH_TIMEOUT_MS = 40_000

/** SSH 目标上的直连配置换算成直连目标形状，复用 connectDirectTarget。 */
export function directViewOf(target: SshTarget): DirectTarget | null {
  if (!target.direct) return null
  return {
    id: target.id,
    kind: 'direct',
    name: target.name,
    host: target.direct.host,
    port: target.direct.port,
    fingerprint: target.direct.fingerprint,
  }
}

export async function connectSshWithFallback(
  context: SshLinkContext,
  createSsh: LinkFactory<SshLinkContext>,
  createDirect: LinkFactory<DirectLinkContext>,
): Promise<TargetLink> {
  const { target, credentials, gate, hooks, signal, forceReplace } = context
  const view = directViewOf(target)
  const token = credentials.directToken
  const ssh = (sshSignal = signal) => createSsh({
    ...context,
    hooks: sshSignal ? {
      ...hooks,
      onState: (state, detail) => { if (!sshSignal.aborted) hooks.onState(state, detail) },
      onClose: (err) => { if (!sshSignal.aborted) hooks.onClose(err) },
    } : hooks,
    gate: signal && !forceReplace ? { verify: (host, port, fingerprint) => gate.verify(host, port, fingerprint, false) } : gate,
    signal: sshSignal,
  })
  if (forceReplace) return ssh()
  if (view && token) {
    const direct = () => createDirect({
      target: view,
      token,
      hooks,
      appVersion: context.appVersion,
      connectTimeoutMs: DIRECT_FALLBACK_TIMEOUT_MS,
      signal,
    })
    // 只有 SSH 能部署 Server，启动恢复时优先走 SSH；更新遇阻时仍可使用已有直连。
    if (signal) {
      try {
        return await openStartupSsh(ssh, signal)
      } catch (err) {
        signal.throwIfAborted()
        const failure = `SSH 更新未完成（${describe(err)}）`
        hooks.onState('connecting', `${failure}，正在尝试直连`)
        try {
          const link = await direct()
          link.notice = `${failure}，已通过直连连接`
          return link
        } catch (directError) {
          throw new Error(`${failure}，直连也失败（${describe(directError)}）`)
        }
      }
    }
    try {
      return await direct()
    } catch (err) {
      hooks.onState('connecting', `直连不可用（${describe(err)}），改用 SSH`)
    }
  }
  return ssh()
}

async function openStartupSsh(ssh: (signal: AbortSignal) => Promise<TargetLink>, startupSignal: AbortSignal): Promise<TargetLink> {
  const controller = new AbortController()
  const signal = AbortSignal.any([startupSignal, controller.signal])
  signal.throwIfAborted()
  const timer = setTimeout(() => controller.abort(new Error('SSH 更新或连接超时')), STARTUP_SSH_TIMEOUT_MS)
  let abort!: () => void
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    const pending = ssh(signal).then((link) => {
      if (signal.aborted) {
        link.close()
        signal.throwIfAborted()
      }
      return link
    })
    return await Promise.race([pending, stopped])
  } catch (err) {
    controller.abort(err)
    throw err
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

function describe(error: unknown): string {
  return redactToken(error instanceof Error ? error.message : String(error))
}
