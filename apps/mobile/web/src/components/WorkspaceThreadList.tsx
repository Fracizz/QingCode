import { useId, useState, useSyncExternalStore } from 'react'
import { laterAt, threadTools, toolsKey, attentionStatus, isTerminalRunning, projectThreadPreview, t } from '@qn/codex-client'
import { ChevronDown } from 'lucide-react'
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
  const [pages, setPages] = useState(0)
  const tools = useSyncExternalStore(threadTools.subscribe, () => threadTools.get()[toolsKey(desktopId, project.targetId)])
  const [showLater, setShowLater] = useState(false)
  const later = searching ? [] : threads.filter((item) => laterAt(tools, item))
  const regular = later.length ? threads.filter((item) => !later.includes(item)) : threads
  const selectedIndex = selectedKey ? regular.findIndex((thread) => workspaceThreadKey(thread) === selectedKey) : -1
  const { shown, remaining, canCollapse } = searching
    ? { shown: threads, remaining: 0, canCollapse: false }
    : projectThreadPreview(regular, previewCount, pages, selectedIndex)
  const label = t('显示更多（{count} 条）', { count: remaining })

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
      {!!later.length && <>
        <button type="button" className="qn-session-more qn-pressable" aria-expanded={showLater}
          onClick={() => setShowLater(!showLater)}>{t('稍后')} · {later.length}<ChevronDown size={16} /></button>
        {showLater && later.map((thread) => <WorkspaceThreadRow key={workspaceThreadKey(thread)}
          thread={thread} project={project} onOpen={() => onOpen(thread)} selected={workspaceThreadKey(thread) === selectedKey} />)}
      </>}
      {(remaining > 0 || canCollapse) && (
        <div className="flex">
          {remaining > 0 && (
            <button type="button" className="qn-session-more qn-pressable" aria-label={`${label} · ${project.name}`}
              aria-expanded={false} onClick={() => setPages(pages + 1)}>
              {label}<ChevronDown size={16} aria-hidden />
            </button>
          )}
          {canCollapse && (
            <button type="button" className="qn-session-more qn-pressable" aria-label={`${t('收起')} · ${project.name}`}
              aria-expanded onClick={() => setPages(0)}>
              {t('收起')}<ChevronDown size={16} aria-hidden />
            </button>
          )}
        </div>
      )}
    </div>
  )
}
