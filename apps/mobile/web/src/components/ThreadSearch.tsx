import { isTargetDisabled, t, threadTools } from '@qn/codex-client'
import { Check, CircleAlert, CircleCheck, CirclePlay, Layers, SlidersHorizontal, type LucideIcon } from 'lucide-react'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { ContentResults } from '../../../../desktop/src/renderer/src/components/ContentResults'
import { serverRpc } from '../client'
import { useDisplayTargets } from '../devices'
import { useApp } from '../store'
import { useThreadFilters, type ThreadFilter } from '../threadFilter'
import type { Project } from '../types'
import { openWorkspaceThread, useWorkspacePreferences, workspaceThreadKey, workspaceToolsKey, type WorkspaceThread } from '../workspace'
import { preferenceKey } from '../workspaceModel'
import { Dialog } from './ui'

export function useSearchTargets() {
  const targets = useDisplayTargets('available')
  const connection = useApp((s) => s.connections.find(({ id }) => id === s.activeId))
  const connected = useApp((s) => s.eventsConnected && s.targets.length > 0)
  const states = useApp((s) => s.targetStates)
  const tools = useSyncExternalStore(threadTools.subscribe, threadTools.get)
  return targets.filter((target) => !isTargetDisabled(target)).map(({ id, name }) => ({
    id, name, ready: connected && states[id]?.state === 'ready', supported: !!tools[workspaceToolsKey(connection, id)]?.search,
  }))
}

/** 正文搜索不受标题和状态筛选限制，命中标题仍优先用本机重命名。 */
export function ThreadContentResults({ desktopId, query, projects, targets, threads, onOpen = openWorkspaceThread }: {
  desktopId: string
  query: string
  projects: Project[]
  targets: ReturnType<typeof useSearchTargets>
  threads: WorkspaceThread[]
  onOpen?: typeof openWorkspaceThread
}) {
  const selectedTargetId = useApp((s) => s.selectedTargetId)
  const selectedProjectId = useApp((s) => s.selectedProjectId)
  const preferences = useWorkspacePreferences()
  const titles = useMemo(() => new Map(threads.map((thread) => [workspaceThreadKey(thread),
    preferences?.threads[preferenceKey(thread)]?.title || thread.title])), [threads, preferences])
  return <ContentResults desktop={desktopId} query={query} projects={projects} targets={targets}
    selectedTargetId={selectedTargetId} selectedProjectId={selectedProjectId}
    title={(project, hit) => titles.get(workspaceThreadKey({
      targetId: project.targetId, projectId: project.id, agent: hit.agent, id: hit.threadId,
    }))}
    rpc={async (targetId, request) => {
      const conn = useApp.getState().connections.find((item) => item.id === desktopId)
      if (!conn) throw new Error('Offline')
      return serverRpc(conn, { targetId, ...request })
    }}
    open={async (project, hit) => {
      const thread = { ...hit, id: hit.threadId, projectId: project.id, targetId: project.targetId, preview: hit.snippet }
      if (hit.archived) await useApp.getState().restoreConversation(project.targetId, thread)
      if (useApp.getState().activeId !== desktopId || !await onOpen(thread, project)) throw new Error('Unavailable')
    }} />
}

const threadFilterOptions: readonly { value: ThreadFilter | null; label: string; icon: LucideIcon }[] = [
  { value: null, label: t('全部状态'), icon: Layers },
  { value: 'attention', label: t('待处理'), icon: CircleAlert },
  { value: 'running', label: t('运行中'), icon: CirclePlay },
  { value: 'unread', label: t('有新结果'), icon: CircleCheck },
]
export const threadFilterEmpty: Record<ThreadFilter, string> = {
  attention: t('没有待处理的对话'), running: t('没有运行中的对话'), unread: t('没有未读的新结果'),
}

export function threadFilterLabel(filter: ThreadFilter | null) {
  return threadFilterOptions.find(({ value }) => value === filter)!.label
}

export function ThreadFilterButton({ threads, selected, onSelect }: {
  threads: WorkspaceThread[]
  selected: ThreadFilter | null
  onSelect: (filter: ThreadFilter | null) => void
}) {
  const [open, setOpen] = useState(false)
  // 常驻左栏跟随对话流式更新，只有展开筛选时才需要统计全部对话。
  const desktopId = useApp((s) => s.activeId)
  const { counts } = useThreadFilters(open ? desktopId : null, threads)
  return <>
    <button type="button" className="qn-thread-filter" data-active={selected ? '' : undefined}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <span className="sr-only">{t('按状态筛选对话')} · {threadFilterLabel(selected)}</span>
      <SlidersHorizontal size={17} aria-hidden />
    </button>
    {open && <Dialog title={t('按状态筛选对话')} onClose={() => setOpen(false)}>
      <div className="qn-project-host-list" role="group" aria-label={t('状态')}>
        {threadFilterOptions.map(({ value, label, icon: Icon }) => (
          <button type="button" key={value ?? 'all'} className="qn-row qn-project-filter-option" aria-pressed={value === selected}
            onClick={() => { onSelect(value); setOpen(false) }}>
            <span className="qn-project-host-icon"><Icon size={16} strokeWidth={1.75} aria-hidden /></span>
            <span className="min-w-0 flex-1">{label}</span>
            <span className="qn-group-count">{value ? counts[value] : threads.length}</span>
            <Check size={18} className={`shrink-0 text-qn-accent${value === selected ? '' : ' invisible'}`} aria-hidden />
          </button>
        ))}
      </div>
    </Dialog>}
  </>
}
