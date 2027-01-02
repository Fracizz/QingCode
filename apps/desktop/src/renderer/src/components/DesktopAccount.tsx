import { useMemo, useState } from 'react'
import { AGENT_CAPABILITIES, forgetAccountDetails, piModelProvider, recheckProviderQuota, type AgentKind } from '@qn/codex-client'
import { configuredAgentRuntime } from '../../../shared/agentOpenConfig'
import { agentPrefs } from '../features/settings/settingsModel'
import { useSettings } from '../features/settings/settingsStore'
import { serverCall } from '../features/workspace/serverCall'
import { agentLabel, sessionKey } from '../lib/agents'
import { call, on } from '../lib/backend'
import { useCodex } from '../store/codex'
import { useModels } from '../store/models'
import { piAccountModel, useRateLimits } from '../store/rateLimits'
import { useTargets } from '../store/targets'
import { AccountCard } from './AccountCard'
import type { OpenConsole } from './AccountTerminal'
import { CodexAccountChange } from './CodexAccountChange'
import { targetDisplayName } from './targetName'

export function DesktopAccount({ targetId, agent, threadId, revision = 0 }: {
  targetId: string; agent: AgentKind; threadId?: string | null; revision?: number
}) {
  const target = useTargets((s) => s.targets.find((item) => item.id === targetId))
  const ready = useTargets((s) => s.states[targetId]?.state === 'ready')
  const settings = useSettings((s) => s.settings)
  const { path, configDir } = agentPrefs(settings, targetId, agent)
  const runtime = useMemo(() => configuredAgentRuntime(agent, { path, configDir }), [agent, path, configDir])
  const current = useCodex((s) => s.currentTargetId === targetId && s.currentAgent === 'pi' ? s.currentThreadId : null)
  const provider = useModels((s) => AGENT_CAPABILITIES[agent].accountScope === 'provider'
    ? piModelProvider(piAccountModel(s, targetId, threadId === undefined ? current : threadId)) : undefined)
  const codexRpc = useCodex((s) => agent === 'codex' ? s.sessions[sessionKey(targetId, agent)]?.rpc : undefined)
  const account = useRateLimits((s) => agent === 'codex' ? s.byTarget[targetId]?.account : null)
  const [restarted, setRestarted] = useState(0)
  const [sync, setSync] = useState(0)
  const open = useMemo<OpenConsole>(() => async (cols, rows) => {
    const home = await call('server.req', { targetId, method: 'fs.home', params: {} }) as { path: string }
    const opened = await serverCall(targetId, 'term.open', {
      cwd: home.path, cols, rows, accountTerminal: { kind: agent, runtime },
    })
    const { termId } = opened
    return {
      opened,
      listen: (receive) => on('server.evt', (event) => {
        if (event.targetId === targetId) receive(event.name, event.payload)
      }),
      attach: (sinceSeq) => serverCall(targetId, 'term.attach', { termId, sinceSeq }),
      write: (data) => serverCall(targetId, 'term.write', { termId, data }),
      resize: (cols, rows) => serverCall(targetId, 'term.resize', { termId, cols, rows }),
      close: () => serverCall(targetId, 'term.close', { termId }),
    }
  }, [agent, targetId, runtime])
  if (!target) return null
  const cacheKey = JSON.stringify([targetId, agent, runtime])
  return <>
    <AccountCard key={JSON.stringify([cacheKey, provider, restarted])} cacheKey={cacheKey} title={targetDisplayName(target) + ' · ' + agentLabel(agent)}
      agent={agent} ready={ready} provider={provider} revision={revision} account={account} codexRpc={codexRpc} open={open}
      query={(force, provider) => {
        if (force && AGENT_CAPABILITIES[agent].accountSync) setSync((n) => n + 1)
        return call('server.req', { targetId, method: 'agent.authStatus', params: {
          agent, ...runtime, provider, details: true, ...(force ? { force: true } : {}),
        } })
      }}
      clear={(provider) => useRateLimits.getState().clearAccount(targetId, agent, provider)}
      refreshQuota={(provider) => {
        const session = useCodex.getState().sessions[sessionKey(targetId, agent)]
        if (agent === 'pi') {
          if (session?.opened) void recheckProviderQuota(session.rpc, provider)
        } else void useRateLimits.getState().refresh(targetId, agent, 'revalidate')
      }} />
    {AGENT_CAPABILITIES[agent].accountSync && <CodexAccountChange key={targetId} targetId={targetId} revision={sync} onRestart={() => {
      forgetAccountDetails(cacheKey)
      setRestarted((n) => n + 1)
    }} />}
  </>
}
