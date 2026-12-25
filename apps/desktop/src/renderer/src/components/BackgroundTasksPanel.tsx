import { useEffect, useRef, useState } from 'react'
import { ChevronRight, Layers, Square, X } from 'lucide-react'
import {
  AGENT_CAPABILITIES, backgroundTaskDetails, backgroundTaskKey, backgroundTaskOutputPreview, backgroundTaskRows, backgroundTaskStatus,
  backgroundTaskTypeLabel, subagentUsageLabel, t, type BackgroundTaskView, type ItemView, type ThreadView,
} from '@qn/codex-client'
import { sessionKey } from '../lib/agents'
import { cn } from '../lib/cn'
import { CHAT_CONTENT_WIDTH_CLASS, SIDE_CHAT_CONTENT_PADDING_CLASS } from '../lib/layout'
import { useCodex } from '../store/codex'
import { useUi } from '../store/ui'
import type { ChatAddress } from '../store/codexState'
import type { BackgroundTasksState } from './backgroundTasksState'
import { LoadingIcon } from './LoadingIcon'
import { PopoverClose, PopoverContent, PopoverRoot, PopoverTrigger } from './primitives'
import { Badge, IconButton } from './ui'

export function useBackgroundTasks(chat: ChatAddress | null, view: ThreadView | undefined): BackgroundTasksState | null {
  const key = chat ? sessionKey(chat.targetId, chat.agent) : null
  const threadId = chat?.threadId
  const supported = useCodex((s) => chat && key
    ? s.sessions[key]?.openedConfig?.backgroundTasks ?? AGENT_CAPABILITIES[chat.agent].backgroundTasks : false)
  const loaded = useCodex((s) => !!(key && threadId && s.sessions[key]?.state.threads[threadId]))
  const opened = useCodex((s) => !!(key && s.sessions[key]?.opened))
  const refresh = useCodex((s) => s.refreshBackgroundTasks)
  const stop = useCodex((s) => s.stopBackgroundTask)
  const inFlight = useRef(new Set<string>())
  const [stopping, setStopping] = useState<ReadonlySet<string>>(inFlight.current)
  const scope = chat && JSON.stringify([chat.targetId, chat.agent, chat.threadId])
  const [selection, setSelection] = useState<{ scope: string; task: BackgroundTaskView } | null>(null)
  const selected = selection?.scope === scope ? selection : null
  const tasks = view?.backgroundTasks
  const selectedKey = selected ? backgroundTaskKey(selected.task) : null
  const selectedTask = tasks?.find((task) => backgroundTaskKey(task) === selectedKey)

  // 重新打开会话或重连后补读一次，之后靠实时通知更新。
  useEffect(() => {
    if (chat && supported && opened && loaded) void refresh(chat)
  }, [chat, supported, opened, loaded, refresh])

  useEffect(() => {
    // 详情打开时保存最近一次进展，任务移出运行列表后仍可读。
    if (selected && selectedTask && selected.task !== selectedTask) setSelection({ ...selected, task: selectedTask })
  }, [selected, selectedTask])
  useEffect(() => {
    if (!supported || selection?.scope !== scope) setSelection(null)
  }, [scope, selection?.scope, supported])

  if (!supported || !chat || !scope || (!tasks?.length && !selected)) return null

  const requestKey = (task: BackgroundTaskView) => JSON.stringify([scope, backgroundTaskKey(task)])
  const stopTask = async (task: BackgroundTaskView) => {
    const session = key ? useCodex.getState().sessions[key] : undefined
    const current = session?.state.threads[chat.threadId]?.backgroundTasks
    const id = requestKey(task)
    if (!session?.opened || inFlight.current.has(id) || !current?.some((item) => backgroundTaskKey(item) === backgroundTaskKey(task))) return false
    inFlight.current.add(id)
    setStopping(new Set(inFlight.current))
    try {
      return await stop(chat, task.id)
    } finally {
      inFlight.current.delete(id)
      setStopping(new Set(inFlight.current))
    }
  }

  return {
    tasks: tasks ?? [], items: view?.items, scope, agent: chat.agent, connected: opened && loaded,
    selectedKey, selectedTask: selectedTask ?? selected?.task,
    choose: (task: BackgroundTaskView | null) => setSelection(task ? { scope, task } : null),
    stopTask, stopping: (task: BackgroundTaskView) => stopping.has(requestKey(task)),
  }
}

/** 消息末尾「后台任务仍在运行」的点击动作：打开第一项任务的详情，可在详情里停止。 */
export function viewBackgroundTask(state: BackgroundTasksState | null, inDeliveryCard = false): (() => void) | undefined {
  const first = state && backgroundTaskRows(state.tasks)[0]?.task
  if (!first) return undefined
  return () => {
    // 详情挂在任务行上，交付卡片收起时先展开。
    const ui = useUi.getState()
    if (inDeliveryCard && ui.turnDeliveryCollapsed) ui.toggleTurnDelivery()
    state.choose(first)
  }
}

/** 当前会话的任务列表，查看详情和停止使用不同的入口。 */
export function BackgroundTasksPanel({ state, compact, inDeliveryCard, contentWidthClassName = CHAT_CONTENT_WIDTH_CLASS.default }: {
  state: BackgroundTasksState
  compact?: boolean
  inDeliveryCard?: boolean
  contentWidthClassName?: string
}) {
  const { tasks, scope, agent, selectedKey, selectedTask, choose } = state
  const rows = backgroundTaskRows(tasks)
  if (selectedTask && !rows.some(({ task }) => backgroundTaskKey(task) === selectedKey)) {
    rows.push({ task: selectedTask, depth: 0 })
  }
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
        {rows.map(({ task, depth }) => {
          const id = backgroundTaskKey(task)
          const label = task.description || task.id
          const active = tasks.includes(task)
          const status = backgroundTaskStatus({ active, connected: state.connected, stopping: state.stopping(task) })
          return <li key={id} className={indent[Math.min(depth, 3)]}>
            <PopoverRoot open={selectedKey === id} onOpenChange={(open) => choose(open ? task : null)}>
              <PopoverTrigger asChild>
                <button type="button" className="flex min-h-8 w-full min-w-0 items-center gap-1.5 rounded-md bg-qn-elevated px-2 py-1 text-start hover:bg-qn-hover focus-visible:outline-qn-outline-hover"
                  data-qn-tip-size="compact" data-qn-tip={label} aria-label={t('查看任务 {name}', { name: label })}>
                  {active && state.connected && <LoadingIcon size={11} />}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate" dir="auto">{label}</span>
                    <span className="block truncate text-ui-xs text-qn-muted">
                      {[status, backgroundTaskTypeLabel(task.type), subagentUsageLabel(task.progress)].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                  <ChevronRight size={14} className="shrink-0 text-qn-muted" aria-hidden />
                </button>
              </PopoverTrigger>
              <PopoverContent aria-label={t('后台任务详情')} side={inDeliveryCard ? 'left' : 'top'}
                className="qn-chat-float qn-scroll max-h-[min(28rem,var(--radix-popover-content-available-height))] w-[min(23rem,calc(100vw-2rem))] overflow-y-auto p-3">
                <BackgroundTaskDetails key={JSON.stringify([scope, id])} state={state} task={task} active={active} />
              </PopoverContent>
            </PopoverRoot>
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

function BackgroundTaskDetails({ state, task, active }: {
  state: BackgroundTasksState
  task: BackgroundTaskView
  active: boolean
}) {
  const [confirming, setConfirming] = useState(false)
  const stopping = state.stopping(task)
  const { label, tone, progress, output, finished } = backgroundTaskDetails(task, state.items, state.agent, {
    active, connected: state.connected, stopping,
  })
  const canStop = state.connected && active && !finished && !stopping && !state.busy
  const showConfirmation = confirming && canStop
  return <div className="space-y-2 text-ui-sm">
    <div className="flex items-start justify-between gap-2">
      <h3 className="min-w-0 whitespace-pre-wrap wrap-anywhere pt-0.5 font-semibold" dir="auto">{task.description || task.id}</h3>
      <PopoverClose asChild>
        <IconButton label={t('关闭')} size="sm" tooltip={false}><X size={14} aria-hidden /></IconButton>
      </PopoverClose>
    </div>
    <div className="flex min-h-7 flex-wrap items-center gap-1.5">
      <Badge>{backgroundTaskTypeLabel(task.type)}</Badge>
      <span role="status"><Badge tone={tone}>{label}</Badge></span>
      {active && !finished && state.stopTask && !showConfirmation && <button type="button"
        className="qn-button-subtle qn-button-quiet qn-button-sm -mr-1 ml-auto inline-flex items-center gap-1.5 text-qn-danger"
        disabled={!canStop} onClick={() => setConfirming(true)}>
        <Square size={12} aria-hidden />{stopping ? t('正在停止…') : t('停止任务')}
      </button>}
    </div>
    {showConfirmation && <div className="flex flex-wrap items-center justify-end gap-2 rounded-lg bg-qn-elevated px-2.5 py-2">
      <p className="mr-auto">{task.type === 'claude_wakeup' ? t('停止此对话的所有定时唤醒？') : t('停止这项后台任务？')}</p>
      <button type="button" className="qn-button-subtle qn-button-sm" autoFocus onClick={() => setConfirming(false)}>{t('取消')}</button>
      <button type="button" className="qn-button qn-button-danger qn-button-sm" onClick={() => {
        setConfirming(false)
        void state.stopTask?.(task)
      }}>{t('确认停止')}</button>
    </div>}
    <div className="space-y-0.5">
      <p className="text-ui-xs text-qn-muted">{t('最近进展')}</p>
      <p className="whitespace-pre-wrap wrap-anywhere">{progress || t('尚未收到任务进展')}</p>
    </div>
    {output && <details className="qn-details group">
      <summary className="flex list-none items-center gap-1 rounded-md py-1 [&::-webkit-details-marker]:hidden">
        <ChevronRight size={14} className="shrink-0 transition-transform group-open:rotate-90" aria-hidden />{t('查看原始输出')}
      </summary>
      <pre className="qn-scroll mt-1 max-h-36 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-md bg-qn-code p-2 text-ui-xs">
        {backgroundTaskOutputPreview(output)}
      </pre>
    </details>}
    {active && !finished && !state.stopTask && state.onTerminal && <div className="space-y-2 border-t border-qn-border pt-2">
      <p className="text-qn-muted">{t('在终端输入 /tasks 可查看输出或停止任务。')}</p>
      <div className="flex justify-end">
        <button type="button" className="qn-button-subtle" onClick={() => {
          state.choose(null)
          state.onTerminal?.()
        }}>{t('前往终端')}</button>
      </div>
    </div>}
  </div>
}
