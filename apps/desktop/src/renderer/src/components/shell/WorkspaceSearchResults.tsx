import { projectPathKey, t, threadTools, toolsKey } from '@qn/codex-client'
import { call } from '../../lib/backend'
import { ContentResults } from '../ContentResults'
import { useSyncExternalStore, useEffect, useMemo, useRef, useState, type Ref } from 'react'
import { Folder } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import type { Project, Target } from '../../../../shared/backendApi'
import { applyThreadPrefs } from '../../lib/threadPrefs'
import { threadKey, type ThreadSummary } from '../../lib/threads'
import { threadListFor, useCodex } from '../../store/codex'
import { threadListKey } from '../../store/codexState'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { useThreadPrefs } from '../../store/threadPrefs'
import { AgentIcon } from '../AgentIcon'
import { targetDisplayName } from '../targetName'
import { EmptyState, ErrorNote, Spinner } from '../ui'

type Result = { project: Project; targetName: string; thread?: ThreadSummary }
export type WorkspaceSearchScope = 'projects' | 'sessions' | 'content'
const PAGE_SIZE = 40

export function WorkspaceSearchResults({ query, scope, targets, listRef, onOpen, onClose }: {
  query: string
  scope: WorkspaceSearchScope
  targets: readonly Target[]
  listRef: Ref<HTMLDivElement>
  onOpen: (project: Project, thread?: ThreadSummary) => void
  onClose: () => void
}) {
  const projectsByTarget = useProjects((s) => s.byTarget)
  const tools = useSyncExternalStore(threadTools.subscribe, threadTools.get)
  const selectedTargetId = useTargets((s) => s.selectedId)
  const selectedProjectId = useProjects((s) => s.selectedId)
  const searchSessions = scope === 'sessions'
  const threadLists = useCodex((s) => scope !== 'projects' ? s.threadLists : null)
  const prefs = useThreadPrefs((s) => scope !== 'projects' ? s.byTarget : null)
  const readyIds = useTargets(useShallow((s) => scope !== 'projects'
    ? targets.map(({ id }) => id).filter((id) => s.states[id]?.state === 'ready') : []))
  const [page, setPage] = useState({ query, scope, size: PAGE_SIZE })
  const requested = useRef(new Set<string>())
  const limit = page.query === query && page.scope === scope ? page.size : PAGE_SIZE

  useEffect(() => {
    const { byTarget, load } = useProjects.getState()
    // 折叠的主机可能还没加载项目，本地配置可直接读取。
    for (const { id } of targets) if (!byTarget[id]) void load(id)
  }, [targets])

  useEffect(() => {
    if (!searchSessions) return
    const state = useCodex.getState()
    // 每台已连接主机只取一次完整对话列表，避免按项目重复请求或边输入边查远端。
    for (const targetId of readyIds) {
      if (!requested.current.has(targetId) && !threadListFor(state, targetId, null)?.loading) {
        void state.refreshThreads({ targetId, cwd: null })
      }
    }
    requested.current = new Set(readyIds)
  }, [readyIds, searchSessions])

  const { results, loading, errors } = useMemo(() => {
    const results: Result[] = []
    const errors: { message: string; retry: () => void }[] = []
    let loading = false
    const matches = (...fields: string[]) => fields.some((field) => field.toLowerCase().includes(query))
    for (const target of targets) {
      const targetId = target.id
      const targetName = targetDisplayName(target)
      const projects = projectsByTarget[targetId]
      const all = threadLists?.[threadListKey({ targetId, cwd: null })]
      const ready = readyIds.includes(targetId)
      if (!projects || projects.loading || (ready && (!all || all.loading))) loading = true
      if (projects?.error) errors.push({ message: projects.error, retry: () => void useProjects.getState().load(targetId) })
      if (ready && all?.error) errors.push({ message: all.error, retry: () => void useCodex.getState().refreshThreads({ targetId, cwd: null }) })

      const byPath = new Map<string, ThreadSummary[]>()
      for (const thread of all?.threads ?? []) {
        const path = projectPathKey(thread.cwd)
        const threads = byPath.get(path)
        if (threads) threads.push(thread)
        else byPath.set(path, [thread])
      }
      for (const project of projects?.projects ?? []) {
        if (project.hidden) continue
        if (!searchSessions) {
          if (matches(project.name, project.path, targetName)) results.push({ project, targetName })
          continue
        }

        const summaries = byPath.get(projectPathKey(project.path)) ?? []
        const threads = new Map(summaries.map((thread) => [threadKey(thread.agent, thread.id), thread]))
        // 主机列表未就绪时继续搜索已有项目缓存。
        if (!ready || !all || all.loading || all.error) {
          for (const thread of threadLists?.[threadListKey({ targetId, cwd: project.path })]?.threads ?? []) {
            threads.set(threadKey(thread.agent, thread.id), thread)
          }
        }
        for (const thread of applyThreadPrefs([...threads.values()], prefs?.[targetId])) {
          if (matches(thread.title)) results.push({ project, targetName, thread })
        }
      }
    }
    return { results, loading, errors }
  }, [projectsByTarget, threadLists, prefs, readyIds, targets, query, searchSessions])

  if (scope === 'content') return <div ref={listRef} role="region" aria-label={t('搜索结果')}
    className="qn-scroll min-h-0 flex-1 overflow-y-auto" onKeyDown={(event) => { if (event.key === 'Escape') onClose() }}>
    <ContentResults desktop={null} query={query} selectedTargetId={selectedTargetId} selectedProjectId={selectedProjectId}
      projects={targets.flatMap(({ id }) => projectsByTarget[id]?.projects ?? [])}
      targets={targets.map((target) => ({ id: target.id, name: targetDisplayName(target), ready: readyIds.includes(target.id),
        supported: !!tools[toolsKey(null, target.id)]?.search }))}
      title={({ targetId, path }, hit) => {
        const custom = prefs?.[targetId]?.names[threadKey(hit.agent, hit.threadId)]
        if (custom) return custom
        for (const cwd of [path, null]) {
          const row = threadLists?.[threadListKey({ targetId, cwd })]?.threads
            .find((item) => item.agent === hit.agent && item.id === hit.threadId)
          if (row) return row.title
        }
      }}
      rpc={(targetId, request) => call('server.req', { targetId, ...request })}
      open={async (project, hit) => {
        const thread = { ...hit, id: hit.threadId, preview: hit.snippet }
        if (hit.archived) await useCodex.getState().restoreThread(project.targetId, thread)
        onOpen(project, thread)
      }} />
  </div>
  return (
    <div ref={listRef} role="region" aria-label={t('搜索结果')} className="qn-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-1"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          onClose()
        }
      }}>
      {results.slice(0, limit).map(({ project, targetName, thread }) => (
        <button key={JSON.stringify([project.targetId, project.id, thread?.agent, thread?.id])} type="button" data-search-result
          className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-qn-outline-hover"
          data-qn-tip={`${thread?.title ?? project.name}\n${targetName} · ${project.path}`}
          onClick={() => onOpen(project, thread)}>
          <span className="size-3.5 shrink-0 text-qn-muted" aria-hidden>
            {!thread && <Folder size={14} />}
          </span>
          <span className={`min-w-0 flex-1 leading-tight ${thread
            ? 'font-(family-name:--qn-session-font-family) text-[length:var(--qn-session-font-size)]'
            : 'font-(family-name:--qn-project-font-family) text-[length:var(--qn-project-font-size)]'}`}>
            <span className="block truncate text-qn-text">{thread?.title ?? project.name}</span>
            <span className={`block truncate text-qn-muted ${thread
              ? 'text-[length:var(--qn-session-detail-font-size)]'
              : 'text-[length:var(--qn-project-detail-font-size)]'}`}>
              {thread ? project.name : project.path} · {targetName}
            </span>
          </span>
          {thread && <AgentIcon agent={thread.agent} />}
        </button>
      ))}
      {results.length > limit && (
        <button type="button" className="qn-button-subtle mt-1 w-full" onClick={() => setPage({ query, scope, size: limit + PAGE_SIZE })}>
          {t('显示更多（{count} 条）', { count: results.length - limit })}
        </button>
      )}
      {loading && <div className="px-2 py-2"><Spinner label={t('正在搜索…')} /></div>}
      {!loading && !results.length && !errors.length && <EmptyState className="py-3">{t('没有匹配结果')}</EmptyState>}
      {errors.length > 0 && <ErrorNote message={errors[0]!.message} variant="compact" onRetry={() => errors.forEach(({ retry }) => retry())} />}
    </div>
  )
}
