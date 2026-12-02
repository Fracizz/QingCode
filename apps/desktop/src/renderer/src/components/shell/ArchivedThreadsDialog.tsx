import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { ArchiveRestore } from 'lucide-react'
import { t } from '@qn/codex-client'
import { agentLabel } from '../../lib/agents'
import { friendlyError } from '../../lib/errors'
import { formatTime, threadKey, type ThreadSummary } from '../../lib/threads'
import { useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { RefreshIcon } from '../LoadingIcon'
import { targetDisplayName } from '../targetName'
import { EmptyState, ErrorNote, Modal, Spinner } from '../ui'

const PAGE_SIZE = 30

const ArchivedThreadRow = memo(function ArchivedThreadRow({ thread, disabled, restoring, onRestore }: {
  thread: ThreadSummary
  disabled: boolean
  restoring: boolean
  onRestore: (thread: ThreadSummary) => Promise<void>
}) {
  return (
    <li className="flex items-center gap-3 py-2" data-qn-tip={[thread.title, thread.cwd].filter(Boolean).join('\n')}>
      <div className="min-w-0 flex-1">
        <p className="truncate font-(family-name:--qn-session-font-family) text-[length:var(--qn-session-font-size)] leading-tight font-medium text-qn-text">{thread.title}</p>
        <p className="truncate font-(family-name:--qn-session-font-family) text-[length:var(--qn-session-detail-font-size)] leading-tight text-qn-muted">
          {agentLabel(thread.agent)} · {formatTime(thread.updatedAt)}{thread.cwd && ` · ${thread.cwd}`}
        </p>
      </div>
      <button
        type="button"
        className="qn-button-subtle inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap"
        aria-label={t('恢复对话 {title}', { title: thread.title })}
        aria-busy={restoring}
        disabled={disabled}
        onClick={() => void onRestore(thread)}
      >
        <ArchiveRestore size={14} aria-hidden="true" /> {restoring ? t('恢复中…') : t('恢复')}
      </button>
    </li>
  )
})

export function ArchivedThreadsDialog({ targetId, onClose }: { targetId: string; onClose: () => void }) {
  const ready = useTargets((state) => state.states[targetId]?.state === 'ready')
  const target = useTargets((state) => state.targets.find((item) => item.id === targetId))
  const name = target ? targetDisplayName(target) : targetId
  const listArchivedThreads = useCodex((state) => state.listArchivedThreads)
  const restoreThread = useCodex((state) => state.restoreThread)
  const [threads, setThreads] = useState<ThreadSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE)
  const [restoring, setRestoring] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const hasLoadedRows = useRef(false)
  const restoredDuringLoad = useRef(new Set<string>())

  useEffect(() => {
    if (!ready) return
    const controller = new AbortController()
    const { signal } = controller
    const applyRows = (rows: ThreadSummary[]) => setThreads(restoredDuringLoad.current.size === 0
      ? rows : rows.filter(({ agent, id }) => !restoredDuringLoad.current.has(threadKey(agent, id))))
    restoredDuringLoad.current.clear()
    setLoading(true)
    setLoadError(null)
    void listArchivedThreads(targetId, {
      signal,
      // 首次打开可先显示顺序已确定的行；刷新时等新结果完整再替换，避免列表跳动。
      onProgress: hasLoadedRows.current ? undefined : applyRows,
    }).then(({ threads, error }) => {
      if (signal.aborted) return
      if (threads.length || !error) {
        applyRows(threads)
        hasLoadedRows.current = threads.length > 0
      }
      setLoadError(error)
    }).catch((error: unknown) => {
      if (!signal.aborted) setLoadError(friendlyError(error, t('加载已归档对话失败')))
    }).finally(() => {
      if (!signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [listArchivedThreads, ready, revision, targetId])

  const reload = () => setRevision((value) => value + 1)
  const restore = useCallback(async (thread: ThreadSummary) => {
    const key = threadKey(thread.agent, thread.id)
    setRestoring(key)
    setRestoreError(null)
    try {
      await restoreThread(targetId, thread)
      // 在后续归档页返回前移除该行，旧回包也不能把它加回来。
      restoredDuringLoad.current.add(key)
      setThreads((list) => list.filter(({ agent, id }) => threadKey(agent, id) !== key))
    } catch (error) {
      setRestoreError(friendlyError(error, t('恢复对话失败')))
    } finally {
      setRestoring(null)
    }
  }, [restoreThread, targetId])

  return (
    <Modal
      title={t('已归档对话')}
      description={t('{name} · 恢复后对话将重新出现在项目列表中。', { name })}
      onClose={onClose}
      width="max-w-2xl"
      className="h-[min(36rem,calc(100vh-80px))]"
      footer={(
        <div className="flex justify-end">
          <button type="button" className="qn-button-subtle inline-flex items-center gap-1.5 whitespace-nowrap"
            aria-busy={ready && loading} disabled={!ready || loading || restoring !== null} onClick={reload}>
            <RefreshIcon loading={ready && loading && threads.length > 0} /> {t('刷新')}
          </button>
        </div>
      )}
    >
      {!ready ? <EmptyState>{t('连接此目标后即可查看已归档对话。')}</EmptyState> : (
        <>
          <ErrorNote message={loadError} onRetry={restoring === null ? reload : undefined} />
          <ErrorNote message={restoreError} onClose={() => setRestoreError(null)} />
          {threads.length > 0 ? (
            <>
              <ul className="divide-y divide-qn-border">
                {threads.slice(0, visibleCount).map((thread) => {
                  const key = threadKey(thread.agent, thread.id)
                  return <ArchivedThreadRow key={key} thread={thread} disabled={restoring !== null} restoring={restoring === key} onRestore={restore} />
                })}
              </ul>
              {threads.length > visibleCount && (
                <div className="flex justify-center border-t border-qn-border pt-3">
                  <button type="button" className="qn-button-subtle" onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}>{t('加载更多')}</button>
                </div>
              )}
            </>
          ) : loading ? (
            <div className="grid h-full place-items-center"><Spinner label={t('正在加载已归档对话…')} /></div>
          ) : !loadError && (
            <EmptyState>{t('暂无已归档对话。')}</EmptyState>
          )}
        </>
      )}
    </Modal>
  )
}
