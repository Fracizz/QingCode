import { useEffect, useState } from 'react'
import { Layers, Square } from 'lucide-react'
import { AGENT_CAPABILITIES, backgroundTaskProgressLabel, backgroundTaskRows, backgroundTaskTypeLabel, t, type BackgroundTaskView } from '@qn/codex-client'
import { sessionKey } from '../lib/agents'
import { cn } from '../lib/cn'
import { CHAT_CONTENT_WIDTH_CLASS, SIDE_CHAT_CONTENT_PADDING_CLASS } from '../lib/layout'
import { useCodex } from '../store/codex'
import type { ChatAddress } from '../store/codexState'
import { LoadingIcon } from './LoadingIcon'
import { Badge, IconButton } from './ui'

export function useBackgroundTasks(chat: ChatAddress | null, tasks: BackgroundTaskView[] | undefined) {
  const key = chat ? sessionKey(chat.targetId, chat.agent) : null
  const threadId = chat?.threadId
  const supported = useCodex((s) => chat && key
    ? s.sessions[key]?.openedConfig?.backgroundTasks ?? AGENT_CAPABILITIES[chat.agent].backgroundTasks : false)
  const loaded = useCodex((s) => !!(key && threadId && s.sessions[key]?.state.threads[threadId]))
  const opened = useCodex((s) => !!(key && s.sessions[key]?.opened))
  const refresh = useCodex((s) => s.refreshBackgroundTasks)
  const stop = useCodex((s) => s.stopBackgroundTask)
  const [stopping, setStopping] = useState<ReadonlySet<string>>(() => new Set())

  // 重新打开会话或重连后补读一次，之后靠实时通知更新。
  useEffect(() => {
    if (chat && supported && opened && loaded) void refresh(chat)
  }, [chat, supported, opened, loaded, refresh])

  if (!supported || !chat || !tasks?.length) return null

  const taskKey = (id: string) => JSON.stringify([chat.targetId, chat.agent, chat.threadId, id])
  const stopTask = async (id: string) => {
    const key = taskKey(id)
    setStopping((current) => new Set(current).add(key))
    try {
      await stop(chat, id)
    } finally {
      setStopping((current) => {
        const next = new Set(current)
        next.delete(key)
        return next
      })
    }
  }

  return { tasks, stopTask, canStop: (id: string) => opened && !stopping.has(taskKey(id)), agent: chat.agent }
}

/** 当前会话里轮次外仍在运行的后台任务，可逐个停止。 */
export function BackgroundTasksPanel({ state, compact, inDeliveryCard, contentWidthClassName = CHAT_CONTENT_WIDTH_CLASS.default }: {
  state: NonNullable<ReturnType<typeof useBackgroundTasks>>
  compact?: boolean
  inDeliveryCard?: boolean
  contentWidthClassName?: string
}) {
  const { tasks, stopTask, canStop, agent } = state
  const indent = inDeliveryCard ? ['', 'pl-2', 'pl-4', 'pl-6'] : ['', 'pl-4', 'pl-8', 'pl-12']
  const content = (
    <section aria-label={t('后台任务')}
      className={cn('text-ui-sm', !inDeliveryCard && ['mx-auto rounded-lg bg-qn-panel px-3 py-2', contentWidthClassName])}>
      <div className={cn('flex flex-wrap items-center gap-x-1.5 text-qn-muted', inDeliveryCard && 'px-1.5 text-ui-xs font-medium')}>
        <Layers size={14} className="shrink-0" aria-hidden />
        <span>{t('后台任务（{count}）', { count: tasks.length })}</span>
        {!inDeliveryCard && agent === 'claude' && <span>{t('· 停止当前轮次不会结束它们')}</span>}
      </div>
      {inDeliveryCard && agent === 'claude' && <p className="mt-0.5 px-1.5 text-ui-xs text-qn-muted">{t('停止当前轮次不会结束后台任务。')}</p>}
      <ul className={cn('mt-1 space-y-0.5', !inDeliveryCard && 'qn-scroll max-h-32 overflow-auto')}>
        {backgroundTaskRows(tasks).map(({ task, depth }) => {
          const progress = backgroundTaskProgressLabel(task)
          const label = task.description || task.id
          return <li key={task.id} className={indent[Math.min(depth, 3)]}>
            <div className="flex min-h-7 items-center gap-1.5 rounded-md bg-qn-elevated px-2">
              <LoadingIcon size={11} />
              <Badge>{backgroundTaskTypeLabel(task.type)}</Badge>
              <div className="min-w-0 flex-1">
                <p className="truncate" data-qn-tip={label}>{label}</p>
                {progress && <p className="wrap-anywhere text-ui-xs text-qn-muted">{progress}</p>}
              </div>
              <IconButton label={t('停止任务 {name}', { name: label })} size="sm"
                disabled={!canStop(task.id)} onClick={() => void stopTask(task.id)}>
                <Square size={11} fill="currentColor" strokeWidth={0} />
              </IconButton>
            </div>
          </li>
        })}
      </ul>
    </section>
  )
  return inDeliveryCard ? content : (
    <div className={cn('shrink-0 pb-1', compact ? SIDE_CHAT_CONTENT_PADDING_CLASS : 'px-6')}>
      {content}
    </div>
  )
}
