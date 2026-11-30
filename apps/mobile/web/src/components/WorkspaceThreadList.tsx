import { t } from '@qn/codex-client'
import { ChevronDown } from 'lucide-react'
import { useState } from 'react'
import { useMobilePreferences } from '../mobilePreferences'
import { useApp } from '../store'
import type { Project } from '../types'
import { placeWorkspaceThread, workspaceThreadKey, type WorkspaceThread } from '../workspace'
import { SortableList } from './SortableList'
import { WorkspaceThreadRow } from './WorkspaceThreadRow'

export function ProjectThreadCount({ name, count, expanded, controls, onToggle }: {
  name: string
  count: number
  expanded: boolean
  controls: string
  onToggle?: () => void
}) {
  return onToggle ? (
    <button type="button" className="qn-project-thread-count qn-group-count qn-project-thread-toggle"
      aria-label={t('{name}，{count} 条对话', { name, count })} aria-controls={controls}
      aria-expanded={expanded} onClick={onToggle}>
      <span className="qn-project-thread-capsule">
        {count}<ChevronDown size={16} aria-hidden />
      </span>
    </button>
  ) : (
    <span className="qn-project-thread-count qn-group-count">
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
      <SortableList items={shown} itemKey={workspaceThreadKey} disabled={searching || !desktopId} className=""
        label={t('{name} 的对话', { name: project.name })}
        onMove={(from, to) => {
          // 预览的末项可能是当前对话，拖动时按完整列表中的位置保存。
          if (desktopId) placeWorkspaceThread(desktopId, project, threads, threads.indexOf(shown[from]!), threads.indexOf(shown[to]!))
        }}>
        {(thread) => <WorkspaceThreadRow thread={thread} selected={workspaceThreadKey(thread) === selectedKey}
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
