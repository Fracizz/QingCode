import {
  AGENT_CAPABILITIES, backgroundTaskDetails, backgroundTaskKey, backgroundTaskOutputPreview, backgroundTaskRows, backgroundTaskStatus,
  backgroundTaskTypeLabel, subagentUsageLabel, t, type AgentKind, type BackgroundTaskView, type ItemView,
} from '@qn/codex-client'
import { ChevronLeft, ChevronRight, Layers, Square } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { sessionKey } from '../agents'
import { useApp } from '../store'
import { Badge, Button, Dialog, LoadingIcon } from './ui'

const NO_TASKS: readonly BackgroundTaskView[] = []

export type BackgroundTasksSheetState = {
  tasks: readonly BackgroundTaskView[]
  items: ItemView[] | undefined
  agent: AgentKind
  ready: boolean
  stopping: ReadonlySet<string>
  /** 当前不能在这里停止时留空，改为提供 onTerminal 入口。 */
  stop?: (task: BackgroundTaskView) => Promise<void>
  onTerminal?: () => void
}

/** 终端聊天输入框上方的后台任务入口。 */
export function BackgroundTasksStrip({ count, onOpen }: { count: number; onOpen: () => void }) {
  return <button type="button" className="qn-run-strip" aria-haspopup="dialog" onClick={onOpen}>
    <Layers size={16} className="shrink-0 text-qn-accent" aria-hidden />
    <span className="min-w-0 flex-1">{t('后台任务（{count}）', { count })}</span>
    <ChevronRight size={15} className="shrink-0 text-qn-muted" aria-hidden />
  </button>
}

/** 当前会话里轮次外仍在运行的后台任务。弹层关着时也要保持读取，所以与列表分开。 */
export function useBackgroundTasks(): BackgroundTasksSheetState {
  const desktopId = useApp((s) => s.activeId)
  const targetId = useApp((s) => s.selectedTargetId)
  const threadId = useApp((s) => s.selectedThreadId)
  const agent = useApp((s) => s.selectedAgent)
  const key = targetId ? sessionKey(targetId, agent) : ''
  const supported = useApp((s) => s.sessions[key]?.backgroundTasksSupported ?? AGENT_CAPABILITIES[agent].backgroundTasks)
  const view = useApp((s) => threadId ? s.sessions[key]?.state.threads[threadId] : undefined)
  const ready = useApp((s) => {
    const session = s.sessions[key]
    return s.eventsConnected && !!threadId && !!session?.opened && !session.linkInterrupted && !!session.state.threads[threadId]
  })
  const refresh = useApp((s) => s.refreshBackgroundTasks)
  const stopTask = useApp((s) => s.stopBackgroundTask)
  const inFlight = useRef(new Set<string>())
  const [stopping, setStopping] = useState<ReadonlySet<string>>(inFlight.current)

  // 打开会话或重连后补读一次，之后靠实时通知更新。
  useEffect(() => {
    if (supported && ready) void refresh()
  }, [supported, ready, refresh, key, threadId])

  const stop = async (task: BackgroundTaskView) => {
    const current = useApp.getState()
    const session = current.sessions[key]
    const id = backgroundTaskKey(task)
    if (!ready || current.activeId !== desktopId || current.selectedTargetId !== targetId || current.selectedAgent !== agent || current.selectedThreadId !== threadId ||
        !current.eventsConnected || !session?.opened || session.linkInterrupted || !threadId || inFlight.current.has(id) ||
        !session.state.threads[threadId]?.backgroundTasks?.some((item) => backgroundTaskKey(item) === id)) return
    inFlight.current.add(id)
    setStopping(new Set(inFlight.current))
    try {
      await stopTask(task.id)
    } finally {
      inFlight.current.delete(id)
      setStopping(new Set(inFlight.current))
    }
  }

  return { tasks: (supported && view?.backgroundTasks) || NO_TASKS, items: view?.items, agent, ready, stopping, stop }
}

/** 在同一个底部弹层内从列表进入详情，已打开的任务结束后保留最后状态。 */
export function BackgroundTasksSheet({ state, onClose }: {
  state: BackgroundTasksSheetState
  onClose: () => void
}) {
  const { tasks, agent } = state
  const [selected, setSelected] = useState<BackgroundTaskView | null>(null)
  const selectedKey = selected ? backgroundTaskKey(selected) : null
  const activeTask = selected && tasks.find((task) => backgroundTaskKey(task) === selectedKey)
  const detail = activeTask ?? selected
  useEffect(() => {
    if (activeTask && activeTask !== selected) setSelected(activeTask)
  }, [activeTask, selected])

  return <Dialog title={detail ? t('后台任务详情') : t('后台任务（{count}）', { count: tasks.length })} onClose={onClose}
    headerActions={detail && <Button variant="ghost" className="qn-icon-button" aria-label={t('返回任务列表')} onClick={() => setSelected(null)}>
      <ChevronLeft size={18} aria-hidden />
    </Button>}>
    {detail ? <BackgroundTaskDetails key={selectedKey} task={detail} active={!!activeTask} state={state} /> : <>
      {agent === 'claude' && tasks.length > 0 && <p className="mb-2 text-xs text-qn-muted">{t('停止当前轮次不会结束后台任务。')}</p>}
      {!tasks.length && <p className="py-3 text-sm text-qn-muted">{t('暂无运行中的后台任务')}</p>}
      <ul>
        {backgroundTaskRows(tasks).map(({ task, depth }) => {
          const name = task.description || task.id
          const id = backgroundTaskKey(task)
          const status = backgroundTaskStatus({ active: true, connected: state.ready, stopping: state.stopping.has(id) })
          return <li key={id} className={['', 'pl-3', 'pl-6', 'pl-9'][Math.min(depth, 3)]}>
            <button type="button" className="qn-queue-item min-h-11 w-full text-start"
              aria-label={t('查看任务 {name}', { name })} onClick={() => setSelected(task)}>
              {state.ready && <LoadingIcon size={13} />}
              <span className="min-w-0 flex-1 py-1">
                <span className="block truncate" dir="auto">{name}</span>
                <span className="block truncate text-xs text-qn-muted">
                  {[status, backgroundTaskTypeLabel(task.type), subagentUsageLabel(task.progress)].filter(Boolean).join(' · ')}
                </span>
              </span>
              <ChevronRight size={16} className="shrink-0 text-qn-muted" aria-hidden />
            </button>
          </li>
        })}
      </ul>
    </>}
  </Dialog>
}

function BackgroundTaskDetails({ state, task, active }: {
  state: BackgroundTasksSheetState
  task: BackgroundTaskView
  active: boolean
}) {
  const [confirming, setConfirming] = useState(false)
  const stopping = state.stopping.has(backgroundTaskKey(task))
  const { label, tone, progress, output, finished } = backgroundTaskDetails(task, state.items, state.agent, {
    active, connected: state.ready, stopping,
  })
  const { stop, onTerminal } = state
  // 终端聊天一次只能停止一项，停止期间其他任务的按钮先不可用。
  const canStop = state.ready && active && !finished && !stopping && !(onTerminal && state.stopping.size)
  const showConfirmation = confirming && canStop
  return <div className="space-y-3 py-1 text-sm">
    <p className="whitespace-pre-wrap wrap-anywhere font-medium" dir="auto">{task.description || task.id}</p>
    <div className="flex flex-wrap items-center gap-2">
      <Badge>{backgroundTaskTypeLabel(task.type)}</Badge>
      <span role="status"><Badge tone={tone}>{label}</Badge></span>
    </div>
    <div className="space-y-1">
      <p className="text-xs text-qn-muted">{t('最近进展')}</p>
      <p className="whitespace-pre-wrap wrap-anywhere">{progress || t('尚未收到任务进展')}</p>
    </div>
    {output && <details className="qn-details group">
      <summary className="flex min-h-11 list-none items-center gap-1 [&::-webkit-details-marker]:hidden">
        <ChevronRight size={16} className="shrink-0 group-open:rotate-90" aria-hidden />{t('查看原始输出')}
      </summary>
      <pre className="qn-pre qn-scroll max-h-40 overflow-auto whitespace-pre-wrap wrap-anywhere">{backgroundTaskOutputPreview(output)}</pre>
    </details>}
    {active && !finished && !stop && onTerminal && <div className="space-y-2 border-t border-qn-divider pt-2">
      <p className="text-qn-muted">{t('在终端输入 /tasks 可查看输出或停止任务。')}</p>
      <div className="flex justify-end"><Button variant="ghost" onClick={onTerminal}>{t('前往终端')}</Button></div>
    </div>}
    {active && !finished && stop && <div className="space-y-2 border-t border-qn-divider pt-2">
      {showConfirmation && <p>{task.type === 'claude_wakeup' ? t('停止此对话的所有定时唤醒？') : t('停止这项后台任务？')}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        {showConfirmation ? <>
          <Button autoFocus onClick={() => setConfirming(false)}>{t('取消')}</Button>
          <Button variant="danger" onClick={() => {
            setConfirming(false)
            void stop(task)
          }}>{t('确认停止')}</Button>
        </> : <Button variant="ghost" disabled={!canStop} className="text-qn-danger" onClick={() => setConfirming(true)}>
          <Square size={14} aria-hidden />{stopping ? t('正在停止…') : t('停止任务')}
        </Button>}
      </div>
    </div>}
  </div>
}
