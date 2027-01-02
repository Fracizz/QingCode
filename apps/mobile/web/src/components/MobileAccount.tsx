import { useMemo } from 'react'
import { AGENT_CAPABILITIES, piModelProvider, recheckProviderQuota, type AgentKind } from '@qn/codex-client'
import type { TermOpenResult } from '@qn/protocol'
import { AccountCard } from '../../../../desktop/src/renderer/src/components/AccountCard'
import type { OpenConsole } from '../../../../desktop/src/renderer/src/components/AccountTerminal'
import { agentLabel, sessionKey } from '../agents'
import { getGateway, serverRpc } from '../client'
import { projectRpc } from '../projectApi'
import { parseProjects } from '../state'
import { useApp } from '../store'
import { piAccountModel } from '../store/quota'
import { subscribeTerminalEvents } from '../terminalEvents'

export function MobileAccount({ targetId, agent, ready, revision }: {
  targetId: string; agent: AgentKind; ready: boolean; revision: number
}) {
  const conn = useApp((s) => s.connections.find((item) => item.id === s.activeId))
  const target = useApp((s) => s.targets.find((item) => item.id === targetId))
  const provider = useApp((s) => AGENT_CAPABILITIES[agent].accountScope === 'provider' ? piModelProvider(piAccountModel(s, targetId)) : undefined)
  const codexRpc = useApp((s) => agent === 'codex' ? s.sessions[sessionKey(targetId, agent)]?.rpc : undefined)
  const account = useApp((s) => agent === 'codex' ? s.rateLimits[targetId]?.account : null)
  const runtimeId = useApp((s) => s.agentSettings?.agents[targetId]?.[agent]?.runtimeId)
  const desktopId = conn?.id
  const open = useMemo<OpenConsole>(() => async (cols, rows) => {
    const app = useApp.getState()
    const connection = app.connections.find((item) => item.id === desktopId)
    if (!connection || app.activeId !== desktopId) throw new Error()
    const projects = parseProjects(await getGateway().rpc(connection, 'projects.list', { targetId }))
    const project = projects.find((p) => p.targetId === targetId && p.id === app.selectedProjectId)
      ?? projects.find((p) => p.targetId === targetId)
    if (!project) throw new Error()
    const opened = await projectRpc<TermOpenResult>(project, 'mobile.term.open',
      { cols, rows, accountTerminal: { kind: agent } }, desktopId)
    const { termId } = opened
    return {
      opened,
      listen: (receive) => subscribeTerminalEvents(connection.id, (event) => {
        if (event.targetId === targetId && event.projectId === project.id) receive(event.name, event.payload)
      }),
      attach: (sinceSeq) => projectRpc(project, 'mobile.term.attach', { termId, sinceSeq }, desktopId),
      write: (data) => projectRpc(project, 'mobile.term.write', { termId, data }, desktopId),
      resize: (cols, rows) => projectRpc(project, 'mobile.term.resize', { termId, cols, rows }, desktopId),
      close: () => getGateway().rpc(connection, 'mobile.term.close', { targetId, projectId: project.id, termId }),
    }
  }, [desktopId, targetId, agent])
  const cacheKey = JSON.stringify([desktopId, conn?.fp, targetId, agent, runtimeId])
  return <AccountCard key={JSON.stringify([cacheKey, provider])} cacheKey={cacheKey}
    title={(target?.name ?? targetId) + ' · ' + agentLabel(agent)} agent={agent} ready={ready && !!conn}
    provider={provider} account={account} codexRpc={codexRpc} revision={revision} open={open}
    query={async (force, provider) => conn && serverRpc(conn, { targetId, method: 'agent.authStatus',
      params: { agent, provider, details: true, ...(force ? { force: true } : {}) } })}
    clear={(provider) => useApp.getState().clearAccount(targetId, agent, provider)}
    refreshQuota={(provider) => {
      const app = useApp.getState()
      if (agent === 'codex') void app.refreshRateLimits(targetId, 'revalidate')
      if (agent === 'claude') void app.refreshClaudeRateLimits(targetId, 'revalidate')
      const session = app.sessions[sessionKey(targetId, agent)]
      if (agent === 'pi' && session?.opened) void recheckProviderQuota(session.rpc, provider)
    }} />
}
