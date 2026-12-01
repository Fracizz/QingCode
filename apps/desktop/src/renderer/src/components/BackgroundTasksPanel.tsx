import { useEffect, useState } from 'react'
import { Layers, Square } from 'lucide-react'
import { AGENT_CAPABILITIES, backgroundTaskProgressLabel, backgroundTaskRows, backgroundTaskTypeLabel, t } from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import { sessionKey } from '../lib/agents'
import { cn } from '../lib/cn'
import { CHAT_CONTENT_WIDTH_CLASS, SIDE_CHAT_CONTENT_PADDING_CLASS } from '../lib/layout'
import { useCodex } from '../store/codex'
import { LoadingIcon } from './LoadingIcon'
import { Badge, IconButton } from './ui'

/** 当前会话里轮次外仍在运行的后台任务，可逐个停止。 */
export function BackgroundTasksPanel({ targetId, agent, threadId, compact, contentWidthClassName = CHAT_CONTENT_WIDTH_CLASS.default }: {
  targetId: string
  agent: AgentKind
  threadId: string
  compact?: boolean
  contentWidthClassName?: string
}) {
  const supported = AGENT_CAPABILITIES[agent].backgroundTasks
  const tasks = useCodex((s) => s.sessions[sessionKey(targetId, agent)]?.state.threads[threadId]?.backgroundTasks)
  const loaded = useCodex((s) => !!s.sessions[sessionKey(targetId, agent)]?.state.threads[threadId])
  const opened = useCodex((s) => !!s.sessions[sessionKey(targetId, agent)]?.opened)
  const refresh = useCodex((s) => s.refreshBackgroundTasks)
  const stop = useCodex((s) => s.stopBackgroundTask)
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set())

  // 重新打开会话或重连后补读一次，之后靠实时通知更新。
  useEffect(() => {
    if (supported && opened && loaded) void refresh({ targetId, agent, threadId })
  }, [supported, opened, loaded, refresh, targetId, agent, threadId])

  if (!supported || !tasks?.length) return null

  const stopTask = async (id: string) => {
    setStopping((current) => new Set(current).add(id))
    try {
      await stop({ targetId, agent, threadId }, id)
    } finally {
      setStopping((current) => {
        const next = new Set(current)
        next.delete(id)
        return next
      })
    }
  }

  return (
    <div className={cn('shrink-0 pb-1', compact ? SIDE_CHAT_CONTENT_PADDING_CLASS : 'px-6')}>
      <section
        aria-label={t('后台任务')}
        className={cn('mx-auto rounded-lg bg-qn-panel px-3 py-2 text-ui-sm', contentWidthClassName)}
      >
        <div className="flex flex-wrap items-center gap-x-1.5 text-qn-muted">
          <Layers size={14} className="shrink-0" aria-hidden />
          <span>{t('后台任务（{count}）', { count: tasks.length })}</span>
          <span>{t('· 停止当前轮次不会结束它们')}</span>
        </div>
        <ul className="qn-scroll mt-1 max-h-32 space-y-0.5 overflow-auto">
          {backgroundTaskRows(tasks).map(({ task, depth }) => {
            const progress = backgroundTaskProgressLabel(task)
            return <li key={task.id} className={['', 'pl-4', 'pl-8', 'pl-12'][Math.min(depth, 3)]}>
              <div className="flex min-h-7 items-center gap-1.5 rounded-md bg-qn-elevated px-2">
                <LoadingIcon size={11} />
                <Badge>{backgroundTaskTypeLabel(task.type)}</Badge>
                <div className="min-w-0 flex-1">
                  <p className="truncate" data-qn-tip={task.description || task.id}>{task.description || task.id}</p>
                  {progress && <p className="wrap-anywhere text-ui-xs text-qn-muted">{progress}</p>}
                </div>
                <IconButton label={t('停止任务 {name}', { name: task.description || task.id })} size="sm"
                  disabled={!opened || stopping.has(task.id)} onClick={() => void stopTask(task.id)}>
                  <Square size={11} fill="currentColor" strokeWidth={0} />
                </IconButton>
              </div>
            </li>
          })}
        </ul>
      </section>
    </div>
  )
}
