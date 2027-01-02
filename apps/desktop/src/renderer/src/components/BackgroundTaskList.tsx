import { useEffect, useRef, useState } from 'react'
import { AlarmClock, Bot, ChevronRight, Layers, Terminal, Workflow, X, type LucideIcon } from 'lucide-react'
import {
  AGENT_CAPABILITIES, backgroundTaskDetails, backgroundTaskKey, backgroundTaskOutputPreview, backgroundTaskRows,
  backgroundTaskTypeLabel, subagentUsageLabel, t, type BackgroundTaskView, type ItemView, type ThreadView,
} from '@qn/codex-client'
import { isBackgroundCommand } from '@qn/protocol'
import { sessionKey } from '../lib/agents'
import { cn } from '../lib/cn'
import { useCodex } from '../store/codex'
import type { ChatAddress } from '../store/codexState'
import type { BackgroundTasksState } from './backgroundTasksState'
import { PopoverClose, PopoverContent, PopoverRoot, PopoverTrigger } from './primitives'
import { TurnElapsed } from './TurnElapsed'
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
    tasks: tasks ?? [], items: view?.items, scope, agent: chat.agent, connected: opened && loaded, turnRunning: view?.status === 'running',
    selectedKey, selectedTask: selectedTask ?? selected?.task,
    choose: (task: BackgroundTaskView | null) => setSelection(task ? { scope, task } : null),
    stopTask, stopping: (task: BackgroundTaskView) => stopping.has(requestKey(task)),
  }
}

const VISIBLE_TASKS = 3
const INDENT = ['', 'pl-4', 'pl-8', 'pl-12']
const actionClass = 'qn-button-subtle qn-button-quiet qn-button-sm shrink-0'

function taskIcon(type: string): LucideIcon {
  if (isBackgroundCommand(type)) return Terminal
  if (type === 'claude_wakeup') return AlarmClock
  if (type === 'local_agent' || type === 'remote_agent') return Bot
  return type === 'local_workflow' ? Workflow : Layers
}

/** 消息末尾的后台任务，每项一行，直接显示状态、用时、详情和停止。visible 为 false 时不计时。 */
export function BackgroundTaskList({ state, visible }: { state: BackgroundTasksState; visible: boolean }) {
  const { tasks, selectedKey, selectedTask } = state
  const [expanded, setExpanded] = useState(false)
  const rows = backgroundTaskRows(tasks)
  // 详情打开时任务结束，保留这一行作为浮层的锚点。
  if (selectedTask && !rows.some(({ task }) => backgroundTaskKey(task) === selectedKey)) rows.push({ task: selectedTask, depth: 0 })
  const shown = expanded ? rows : rows.filter(({ task }, index) => index < VISIBLE_TASKS || backgroundTaskKey(task) === selectedKey)
  const hidden = rows.length - shown.length
  return <section aria-label={t('后台任务')} className="text-ui text-qn-muted">
    <ul className="space-y-0.5">
      {shown.map(({ task, depth }) => <li key={backgroundTaskKey(task)} className={INDENT[Math.min(depth, 3)]}>
        <BackgroundTaskRow state={state} task={task} visible={visible} />
      </li>)}
    </ul>
    {(hidden > 0 || (expanded && rows.length > VISIBLE_TASKS)) && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
      className="qn-button-subtle qn-button-quiet qn-button-sm ml-3.5">
      {expanded ? t('收起') : t('其余 {count} 项任务', { count: hidden })}
    </button>}
  </section>
}

function BackgroundTaskRow({ state, task, visible }: { state: BackgroundTasksState; task: BackgroundTaskView; visible: boolean }) {
  const [confirming, setConfirming] = useState(false)
  const key = backgroundTaskKey(task)
  const name = task.description || task.id
  const active = state.tasks.some((item) => backgroundTaskKey(item) === key)
  const stopping = state.stopping(task)
  const details = backgroundTaskDetails(task, state.items, state.agent, {
    active, connected: state.connected, stopping, waiting: !state.turnRunning,
  })
  const running = state.connected && active && !details.finished
  const canStop = running && !stopping && !state.busy
  const Icon = taskIcon(task.type)
  // 定时唤醒的说明已写明在等待。
  const showStatus = task.type !== 'claude_wakeup' || !running || stopping
  return <>
    <div className="flex min-h-7 min-w-0 items-center gap-2">
      <Icon size={14} className="shrink-0" aria-hidden />
      <span className="flex min-w-0" data-qn-tip={name} data-qn-tip-align="start" data-qn-tip-size="compact">
        {showStatus && <span className="shrink-0 whitespace-pre"><span role="status">{details.label}</span> · </span>}
        <span className="truncate" dir="auto">{name}</span>
      </span>
      {running && visible && task.startedAt !== undefined && <TurnElapsed since={task.startedAt} className="ml-1" />}
      <span className="flex shrink-0 items-center">
        <PopoverRoot open={state.selectedKey === key} onOpenChange={(open) => state.choose(open ? task : null)}>
          <PopoverTrigger asChild>
            <button type="button" className={actionClass} aria-label={t('查看任务 {name}', { name })}>{t('详情')}</button>
          </PopoverTrigger>
          <PopoverContent aria-label={t('后台任务详情')} side="top" align="end"
            className="qn-chat-float qn-scroll max-h-[min(28rem,var(--radix-popover-content-available-height))] w-[min(23rem,calc(100vw-2rem))] overflow-y-auto p-3">
            <BackgroundTaskDetails state={state} task={task} active={active} details={details} />
          </PopoverContent>
        </PopoverRoot>
        {state.stopTask && active && !details.finished && !stopping && <button type="button" className={actionClass}
          aria-label={t('停止任务 {name}', { name })} aria-expanded={confirming && canStop} disabled={!canStop}
          onClick={() => setConfirming(!confirming)}>{t('停止')}</button>}
      </span>
    </div>
    {confirming && canStop && <div className="my-1 ml-5.5 flex w-fit max-w-full flex-wrap items-center gap-2 rounded-lg bg-qn-elevated px-2.5 py-2 text-ui-sm text-qn-text">
      <p>{task.type === 'claude_wakeup' ? t('停止此对话的所有定时唤醒？') : t('停止这项后台任务？')}</p>
      <button type="button" className="qn-button-subtle qn-button-sm" autoFocus onClick={() => setConfirming(false)}>{t('取消')}</button>
      <button type="button" className="qn-button qn-button-danger qn-button-sm" onClick={() => {
        setConfirming(false)
        void state.stopTask?.(task)
      }}>{t('确认停止')}</button>
    </div>}
  </>
}

function BackgroundTaskDetails({ state, task, active, details: { label, tone, progress, output, finished } }: {
  state: BackgroundTasksState
  task: BackgroundTaskView
  active: boolean
  details: ReturnType<typeof backgroundTaskDetails>
}) {
  const usage = subagentUsageLabel(task.progress)
  return <div className="space-y-2 text-ui-sm">
    <div className="flex items-start justify-between gap-2">
      <h3 className="min-w-0 whitespace-pre-wrap wrap-anywhere pt-0.5 font-semibold" dir="auto">{task.description || task.id}</h3>
      <PopoverClose asChild>
        <IconButton label={t('关闭')} size="sm" tooltip={false}><X size={14} aria-hidden /></IconButton>
      </PopoverClose>
    </div>
    <div className="flex min-h-7 flex-wrap items-center gap-1.5">
      <Badge>{backgroundTaskTypeLabel(task.type)}</Badge>
      <Badge tone={tone}>{label}</Badge>
      {usage && <span className="text-ui-xs text-qn-muted">{usage}</span>}
    </div>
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
    {state.agent === 'claude' && state.turnRunning && active && !finished && <p className="text-ui-xs text-qn-muted">{t('停止当前轮次不会结束后台任务。')}</p>}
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
