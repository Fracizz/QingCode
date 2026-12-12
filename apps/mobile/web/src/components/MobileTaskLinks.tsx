import { isTargetDisabled, relatedTask, taskLinkScope, translateMessage, type RelatedTask } from '@qn/codex-client'
import { RelatedTasks } from '../../../../desktop/src/renderer/src/features/terminal/TerminalTaskTree'
import { terminalLinkOf, useAgentTerminals } from '../agentTerminals'
import { sessionKey } from '../agents'
import { useApp } from '../store'
import type { Project } from '../types'
import { useWorkspace, visibleWorkspaceThreads, workspaceProjectKey } from '../workspace'

export function MobileTaskLinks({ desktopId, project, sessionId }: { desktopId: string; project: Project; sessionId: string }) {
  const connection = useApp((s) => desktopId === s.activeId && s.connections.find((item) => item.id === desktopId))
  const targets = useApp((s) => s.targets)
  const states = useApp((s) => s.targetStates)
  const connected = useApp((s) => s.eventsConnected)
  const agents = useApp((s) => s.agentSettings?.agents)
  const sessions = useApp((s) => s.sessions)
  const archived = useApp((s) => s.archivedThreads)
  const projects = useWorkspace((s) => s.projects[desktopId])
  const listed = useWorkspace((s) => s.threads[desktopId])
  const terminals = useAgentTerminals()
  if (!connection || project.trusted === false) return null
  const byProject = new Map(projects?.items.map((item) => [workspaceProjectKey(item), item]))
  const options: RelatedTask[] = []
  for (const thread of visibleWorkspaceThreads(listed ?? [], desktopId, archived)) {
    const { targetId, projectId, agent, id } = thread
    if (thread.localDraftId || (targetId === project.targetId && agent === 'claude' && id === sessionId)) continue
    const source = byProject.get(workspaceProjectKey({ targetId, id: projectId }))
    const target = targets.find((item) => item.id === targetId)
    if (!source || source.trusted === false || !target || isTargetDisabled(target) || agents?.[targetId]?.[agent]?.enabled === false) continue
    const terminal = terminalLinkOf(terminals, desktopId, targetId, projectId, agent, id)
    options.push(relatedTask({
      project: source, thread, host: target.kind === 'local' ? translateMessage(target.name) : target.name,
      threads: sessions[sessionKey(targetId, agent)]?.state.threads, terminal,
      connected: connected && states[targetId]?.state === 'ready',
    }))
  }
  const device = JSON.stringify([desktopId, connection.fp, connection.pairingId])
  const scope = taskLinkScope(device, project.targetId, project.id, sessionId)
  return <RelatedTasks key={scope} options={options} scope={scope} />
}
