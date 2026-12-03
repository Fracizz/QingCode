import { useEffect, useMemo, useRef, useState } from 'react'
import { Archive, ArchiveRestore } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { t } from '@qn/codex-client'
import type { Project } from '../../../../shared/backendApi'
import { agentLabel, sessionKey } from '../../lib/agents'
import { friendlyError } from '../../lib/errors'
import { applyThreadPrefs } from '../../lib/threadPrefs'
import { formatTime, isThreadInProgress, threadKey, type ThreadSummary } from '../../lib/threads'
import { threadListFor, useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { useThreadPrefs } from '../../store/threadPrefs'
import { AgentIcon } from '../../components/AgentIcon'
import { Checkbox, EmptyState, ErrorNote, Modal, Spinner } from '../../components/ui'
import { Segmented } from '../settings/fields'

const noThreads: readonly ThreadSummary[] = []
const keyOf = (thread: ThreadSummary) => threadKey(thread.agent, thread.id)
type Mode = 'archive' | 'restore'

export function ManageThreadsDialog({ project, targetName, onClose, restoreFocus }: {
  project: Project
  targetName: string
  onClose: () => void
  restoreFocus: () => void
}) {
  const { targetId, path: cwd } = project
  const ready = useTargets((state) => state.states[targetId]?.state === 'ready')
  const list = useCodex((state) => threadListFor(state, targetId, cwd))
  const refreshThreads = useCodex((state) => state.refreshThreads)
  const archiveThreads = useCodex((state) => state.archiveProjectThreads)
  const listArchivedThreads = useCodex((state) => state.listArchivedThreads)
  const restoreThreads = useCodex((state) => state.restoreProjectThreads)
  const prefs = useThreadPrefs((state) => state.byTarget[targetId])
  const rawThreads = list?.threads ?? noThreads
  const unarchived = useMemo(() => applyThreadPrefs(rawThreads, prefs), [rawThreads, prefs])
  const [mode, setMode] = useState<Mode>('archive')
  const restoring = mode === 'restore'
  const [archivedList, setArchivedList] = useState<{ threads: readonly ThreadSummary[]; loading: boolean; error: string | null }>({
    threads: noThreads, loading: true, error: null,
  })
  const [archiveRevision, setArchiveRevision] = useState(0)
  const restoredDuringLoad = useRef(new Set<string>())
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const selectionAnchor = useRef<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [completed, setCompleted] = useState(0)
  const [batchError, setBatchError] = useState<string | null>(null)
  const [failures, setFailures] = useState(new Map<string, { thread: ThreadSummary; message: string }>())

  const threads = restoring ? archivedList.threads : unarchived
  // 某个 Agent 刷新失败时，仍保留本批次的失败行和原因，方便重试。
  const rows = useMemo(() => {
    const present = new Set(threads.map(keyOf))
    const missing = [...failures.values()].flatMap(({ thread }) => present.has(keyOf(thread)) ? [] : [thread])
    return [...threads, ...missing]
  }, [threads, failures])
  const activeKeys = useCodex(useShallow((state) => new Set(restoring ? [] : rows.filter((thread) =>
    isThreadInProgress(thread, state.sessions[sessionKey(targetId, thread.agent)]?.state.threads[thread.id]),
  ).map(keyOf))))
  const eligible = rows.filter((thread) => !activeKeys.has(keyOf(thread)))
  const selection = eligible.filter((thread) => selected.has(keyOf(thread)))
  const allSelected = eligible.length > 0 && selection.length === eligible.length
  const visibleList = restoring ? archivedList : list
  const loading = visibleList?.loading ?? true
  const canSelect = ready && !busy && !loading

  useEffect(() => {
    if (ready && !restoring && !threadListFor(useCodex.getState(), targetId, cwd)?.loading) {
      void refreshThreads({ targetId, cwd })
    }
  }, [ready, restoring, refreshThreads, targetId, cwd])

  useEffect(() => {
    if (!ready || !restoring) return
    const controller = new AbortController()
    const { signal } = controller
    restoredDuringLoad.current.clear()
    setArchivedList((previous) => ({ ...previous, loading: true, error: null }))
    void listArchivedThreads(targetId, { cwd, signal }).then(({ threads, error }) => {
      if (signal.aborted) return
      setArchivedList((previous) => ({
        threads: (threads.length || !error ? threads : previous.threads).filter((thread) => !restoredDuringLoad.current.has(keyOf(thread))),
        loading: false,
        error,
      }))
    }).catch((error: unknown) => {
      if (signal.aborted) return
      setArchivedList((previous) => ({ ...previous, loading: false, error: friendlyError(error, t('加载已归档对话失败')) }))
    })
    return () => controller.abort()
  }, [ready, restoring, listArchivedThreads, targetId, cwd, archiveRevision])

  const changeMode = (next: Mode) => {
    if (next === mode || busy) return
    setMode(next)
    setSelected(new Set())
    selectionAnchor.current = null
    setCompleted(0)
    setBatchError(null)
    setFailures(new Map())
    if (next === 'restore') setArchivedList({ threads: noThreads, loading: true, error: null })
  }

  const toggle = (key: string, checked: boolean) => {
    selectionAnchor.current = key
    setSelected((previous) => {
      const next = new Set(previous)
      if (checked) next.add(key)
      else next.delete(key)
      return next
    })
  }

  const submit = async () => {
    if (!canSelect || !selection.length) return
    setBusy(true)
    setBatchError(null)
    try {
      const errors = await (restoring ? restoreThreads : archiveThreads)(targetId, cwd, selection)
      const nextFailures = new Map(failures)
      const restoredKeys = new Set<string>()
      for (const thread of selection) {
        const key = keyOf(thread)
        const message = errors.get(key)
        if (message) nextFailures.set(key, { thread, message })
        else {
          nextFailures.delete(key)
          if (restoring) restoredKeys.add(key)
        }
      }
      if (restoredKeys.size) {
        for (const key of restoredKeys) restoredDuringLoad.current.add(key)
        setArchivedList((previous) => ({ ...previous, threads: previous.threads.filter((thread) => !restoredKeys.has(keyOf(thread))) }))
      }
      setFailures(nextFailures)
      selectionAnchor.current = null
      setSelected(new Set(errors.keys()))
      setCompleted((total) => total + selection.length - errors.size)
    } catch (error) {
      setBatchError(friendlyError(error, restoring ? t('恢复对话失败') : t('归档失败')))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={t('批量管理')}
      description={<span className="break-all">{targetName} · {project.name}</span>}
      onClose={busy ? undefined : onClose}
      onCloseAutoFocus={(event) => {
        event.preventDefault()
        restoreFocus()
      }}
      width="max-w-2xl"
      footer={(
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Checkbox
            checked={allSelected}
            disabled={!canSelect || !eligible.length}
            onChange={(checked) => {
              selectionAnchor.current = null
              setSelected(new Set(checked ? eligible.map(keyOf) : []))
            }}
          >
            {restoring ? t('全选已归档对话') : t('全选可归档对话')}
          </Checkbox>
          <div className="flex flex-wrap items-center gap-3">
            <span role="status" className="text-ui-sm text-qn-muted">
              {busy ? (restoring ? t('恢复中…') : t('正在归档…')) : t('已选择 {count} 个对话', { count: selection.length })}
            </span>
            <button
              type="button"
              className={`qn-button-subtle inline-flex items-center gap-1.5 disabled:opacity-55 ${restoring ? '' : 'qn-archive-action'}`}
              disabled={!canSelect || !selection.length}
              onClick={() => void submit()}
            >
              {restoring ? <><ArchiveRestore size={14} aria-hidden /> {t('批量恢复')}</> : <><Archive size={14} aria-hidden /> {t('批量归档')}</>}
            </button>
          </div>
        </div>
      )}
    >
      <div className="sticky -top-2 z-10 bg-qn-panel pb-2 pt-2">
        <Segmented<Mode>
          ariaLabel={t('对话状态')}
          value={mode}
          options={[
            { value: 'archive', label: t('未归档对话'), disabled: busy },
            { value: 'restore', label: t('已归档对话'), disabled: busy },
          ]}
          onChange={changeMode}
        />
      </div>
      {completed > 0 && <p role="status" className="mb-2 text-qn-muted">{restoring
        ? t('已恢复 {count} 个对话。', { count: completed })
        : t('已归档 {count} 个对话，可从「已归档对话」恢复。', { count: completed })}</p>}
      <ErrorNote message={batchError ?? (failures.size
        ? (restoring ? t('{count} 个对话恢复失败，请查看原因后重试。', { count: failures.size })
          : t('{count} 个对话归档失败，请查看原因后重试。', { count: failures.size }))
        : null)} />
      {!ready && <EmptyState>{t('连接此目标后即可批量管理对话。')}</EmptyState>}
      {ready && <ErrorNote message={visibleList?.error ?? null} onRetry={busy || loading ? undefined : () => {
        if (restoring) setArchiveRevision((value) => value + 1)
        else void refreshThreads({ targetId, cwd })
      }} />}
      {ready && loading && !rows.length && <div className="py-5"><Spinner label={restoring ? t('正在加载已归档对话…') : t('加载对话…')} /></div>}
      {ready && !loading && !visibleList?.error && !rows.length && <EmptyState>{restoring
        ? t('暂无已归档对话。') : t('此项目没有可管理的对话。')}</EmptyState>}
      <ul className="divide-y divide-qn-border">
        {rows.map((thread, index) => {
          const key = keyOf(thread)
          const active = activeKeys.has(key)
          const message = failures.get(key)?.message
          return (
            <li
              key={key}
              className="py-2 [&_label]:select-none [&_label>span]:min-w-0"
              data-qn-tip={thread.title}
              onClickCapture={(event) => {
                if (!event.shiftKey || !canSelect || active || !(event.target instanceof Element) || !event.target.closest('label')) return
                const anchor = selectionAnchor.current
                if (anchor === null || activeKeys.has(anchor)) return
                const start = rows.findIndex((row) => keyOf(row) === anchor)
                if (start < 0) return
                // 在标签将点击转发给复选框前处理范围选择。
                event.preventDefault()
                const range = rows.slice(Math.min(start, index), Math.max(start, index) + 1)
                  .map(keyOf).filter((rowKey) => !activeKeys.has(rowKey))
                setSelected((previous) => new Set([...previous, ...range]))
              }}
            >
              <Checkbox checked={selected.has(key) && !active} onChange={(checked) => toggle(key, checked)} disabled={!canSelect || active}>
                <span className="block truncate font-medium">{thread.title}</span>
                <span className="flex items-center gap-1 text-ui-sm text-qn-muted">
                  <AgentIcon agent={thread.agent} />
                  <span>{agentLabel(thread.agent)} · {formatTime(thread.updatedAt)}</span>
                </span>
              </Checkbox>
              {active && <p className="pl-6 text-ui-sm text-qn-muted">{t('对话有进行中的任务或待处理请求')}</p>}
              {message && <p className="wrap-anywhere pl-6 text-ui-sm text-qn-text">{message}</p>}
            </li>
          )
        })}
      </ul>
    </Modal>
  )
}
