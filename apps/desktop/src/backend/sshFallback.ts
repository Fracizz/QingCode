import type { DirectTarget, SshTarget } from '../shared/backendApi'
import { resolveAgentCliXRoute } from './agentCliX'
import { redactToken } from './remoteCommands'
import type { DirectLinkContext, LinkFactory, SshLinkContext, TargetLink } from './types'

// SSH 目标只短暂尝试直连，随后回退 SSH。
const DIRECT_FALLBACK_TIMEOUT_MS = 5_000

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
  const { target, credentials, gate, hooks, signal, forceReplace, startup } = context
  const view = directViewOf(target)
  const token = credentials.directToken
  const relay = await resolveAgentCliXRoute(target, context.resourcesPath, signal)
  const ssh = () => createSsh({
    ...context,
    resolvedAgentCliX: relay,
    gate: startup ? { verify: (host, port, fingerprint) => gate.verify(host, port, fingerprint, false) } : gate,
  })
  if (forceReplace || relay.kind === 'relay') return ssh()
  if (view && token) {
    try {
      return await createDirect({
        target: view,
        token,
        hooks,
        appVersion: context.appVersion,
        connectTimeoutMs: DIRECT_FALLBACK_TIMEOUT_MS,
        signal,
      })
    } catch (directError) {
      signal?.throwIfAborted()
      const reason = describe(directError)
      hooks.onState('connecting', `直连不可用（${reason}），改用 SSH`)
      try {
        return await ssh()
      } catch (sshError) {
        signal?.throwIfAborted()
        if (!startup) throw sshError
        throw new Error(`直连不可用（${reason}），SSH 也失败（${describe(sshError)}）`)
      }
    }
  }
  return ssh()
}

function describe(error: unknown): string {
  return redactToken(error instanceof Error ? error.message : String(error))
}
