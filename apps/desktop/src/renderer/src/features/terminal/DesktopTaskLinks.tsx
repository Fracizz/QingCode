import { isTargetDisabled, projectPathKey, relatedTask, taskLinkScope, translateMessage, type RelatedTask } from '@qn/codex-client'
import { sessionKey } from '../../lib/agents'
import { useCodex } from '../../store/codex'
import { threadListKey } from '../../store/codexState'
import { useProjects } from '../../store/projects'
import { sidebarTargets, useTargets } from '../../store/targets'
import { useSetting } from '../settings/settingsStore'
import { agentThreadKey, useAgentTerminals } from './agentTerminals'
import { RelatedTasks } from './TerminalTaskTree'

export function DesktopTaskLinks({ targetId, cwd, sessionId }: { targetId: string; cwd: string; sessionId: string }) {
  const projects = useProjects((s) => s.byTarget)
  const targets = useTargets((s) => s.targets)
  const selected = useTargets((s) => s.selectedId)
  const sidebar = useTargets((s) => s.sidebarIds)
  const states = useTargets((s) => s.states)
  const agents = useSetting((settings) => settings.agents)
  const lists = useCodex((s) => s.threadLists)
  const sessions = useCodex((s) => s.sessions)
  const links = useAgentTerminals((s) => s.links)
  const statuses = useAgentTerminals((s) => s.status)
  const busy = useAgentTerminals((s) => s.busy)
  const root = projects[targetId]?.projects.find((entry) => projectPathKey(entry.path) === projectPathKey(cwd))
  if (!root?.trusted || root.hidden) return null
  const options: RelatedTask[] = []
  for (const target of sidebarTargets(targets, sidebar, selected)) {
    if (isTargetDisabled(target)) continue
    const id = target.id
    for (const project of projects[id]?.projects ?? []) {
      if (project.hidden || !project.trusted) continue
      const list = lists[threadListKey({ targetId: id, cwd: project.path })]
      for (const thread of list?.threads ?? []) {
        if (agents[id]?.[thread.agent]?.enabled === false) continue
        if (targetId === id && thread.agent === 'claude' && thread.id === sessionId) continue
        const term = links[id]?.[agentThreadKey(thread.agent, thread.id)]?.termId
        options.push(relatedTask({
          project, thread, host: target.kind === 'local' ? translateMessage(target.name) : target.name,
          threads: sessions[sessionKey(id, thread.agent)]?.state.threads, connected: states[id]?.state === 'ready',
          terminal: term ? { status: statuses[id]?.[term], busy: busy[id]?.[term] } : undefined,
        }))
      }
    }
  }
  const scope = taskLinkScope('desktop', targetId, root.id, sessionId)
  return <RelatedTasks key={scope} options={options} scope={scope} />
}
