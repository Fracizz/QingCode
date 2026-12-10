import { attentionStatus, isTerminalRunning, t } from '@qn/codex-client'
import { ChevronDown } from 'lucide-react'
import { useId, useState } from 'react'
import { terminalLinkOf, useAgentTerminals, useProjectTerminalSync } from '../agentTerminals'
import { sessionKey } from '../agents'
import { useMobilePreferences } from '../mobilePreferences'
import { useApp } from '../store'
import { attentionScope, useAttention } from '../threadAttention'
import type { Project } from '../types'
import { placeWorkspaceThread, recentThreadStatus, workspaceThreadKey, type WorkspaceThread } from '../workspace'
import { SortableList } from './SortableList'
import { WorkspaceThreadRow } from './WorkspaceThreadRow'

export function useProjectRunning(targetId: string, threads: WorkspaceThread[]): boolean {
  const desktopId = useApp((s) => s.activeId)
  const attention = useAttention((snapshot) => desktopId ? snapshot[attentionScope(desktopId, targetId)] : undefined)
  // 与电脑侧栏一致：终端里的 Agent 正在工作也算有运行中的对话。
  const terminalRunning = useAgentTerminals((state) => !!desktopId && threads.some((thread) => {
    const link = terminalLinkOf(state, desktopId, targetId, thread.projectId, thread.agent, thread.id)
    return !!link && isTerminalRunning(link.status, link.busy)
  }))
  const chatRunning = useApp((s) => s.eventsConnected && s.targetStates[targetId]?.state === 'ready' && threads.some((thread) => {
    const status = recentThreadStatus(thread, s.sessions[sessionKey(targetId, thread.agent)]?.state.threads)
    const entry = attention?.find(({ agent, threadId }) => agent === thread.agent && threadId === thread.id)
    return attentionStatus(entry, status) === 'running'
  }))
  return terminalRunning || chatRunning
}

export function ProjectRunningDot({ id }: { id?: string }) {
  return <span id={id} className="size-1.5 shrink-0 rounded-full bg-qn-status-dot-running"
    role="img" aria-label={t('有运行中的对话')} />
}

export function ProjectThreadCount({ name, count, expanded, controls, onToggle, running = false }: {
  name: string
  count: number
  expanded: boolean
  controls: string
  onToggle?: () => void
  running?: boolean
}) {
  const statusId = useId()
  const dot = running ? <ProjectRunningDot id={statusId} /> : null

  return onToggle ? (
    <button type="button" className="qn-project-thread-count qn-group-count qn-project-thread-toggle gap-1"
      aria-label={t('{name}，{count} 条对话', { name, count })} aria-controls={controls}
      aria-describedby={running ? statusId : undefined} aria-expanded={expanded} onClick={onToggle}>
      {dot}
      <span className="qn-project-thread-capsule">
        {count}<ChevronDown size={16} aria-hidden />
      </span>
    </button>
  ) : (
    <span className="qn-project-thread-count qn-group-count gap-1">
      {dot}
      <span aria-hidden>{count}</span>
      <span className="sr-only">{t('{count} 条对话', { count })}</span>
    </span>
  )
}

export function WorkspaceThreadList({ project, threads, searching, selectedKey, onOpen }: {
  project: Project
  threads: WorkspaceThread[]
  searching: boolean
  selectedKey?: string
  onOpen: (thread: WorkspaceThread) => void
}) {
  const desktopId = useApp((s) => s.activeId)
  // 展开的项目分组才同步终端：收起时行不显示，不必轮询。
  useProjectTerminalSync(project)
  const previewCount = useMobilePreferences((s) => s.sessionPreviewCount)
  const [expanded, setExpanded] = useState(false)
  const remaining = threads.length - previewCount
  const showPreview = !searching && !expanded && remaining > 0
  const shown = showPreview ? threads.slice(0, previewCount) : threads
  // 和电脑侧栏一样，预览条数用完时保留当前对话。
  if (showPreview && selectedKey) {
    const selectedIndex = threads.findIndex((thread) => workspaceThreadKey(thread) === selectedKey)
    if (selectedIndex >= previewCount) shown[previewCount - 1] = threads[selectedIndex]!
  }
  const label = expanded ? t('收起') : t('显示更多（{count} 条）', { count: remaining })

  return (
    <div className="qn-list-group qn-list-plain">
      <SortableList items={shown} itemKey={workspaceThreadKey} handle=".qn-thread-content" disabled={searching || !desktopId} className=""
        label={t('{name} 的对话', { name: project.name })}
        onMove={(from, to) => {
          // 预览的末项可能是当前对话，拖动时按完整列表中的位置保存。
          if (desktopId) placeWorkspaceThread(desktopId, project, threads, threads.indexOf(shown[from]!), threads.indexOf(shown[to]!))
        }}>
        {(thread) => <WorkspaceThreadRow thread={thread} project={project} selected={workspaceThreadKey(thread) === selectedKey}
          onOpen={() => onOpen(thread)} />}
      </SortableList>
      {!searching && remaining > 0 && (
        <button type="button" className="qn-session-more qn-pressable" aria-label={`${label} · ${project.name}`}
          aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
          {label}<ChevronDown size={16} aria-hidden />
        </button>
      )}
    </div>
  )
}
