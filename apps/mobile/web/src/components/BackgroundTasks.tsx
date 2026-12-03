import { AGENT_CAPABILITIES, backgroundTaskProgressLabel, backgroundTaskRows, backgroundTaskTypeLabel, t, type BackgroundTaskView } from '@qn/codex-client'
import { Square } from 'lucide-react'
import { useEffect, useState } from 'react'
import { sessionKey } from '../agents'
import { useApp } from '../store'
import { Badge, Button, LoadingIcon } from './ui'

const NO_TASKS: readonly BackgroundTaskView[] = []

/** 当前会话里轮次外仍在运行的后台任务。弹层关着时也要保持读取，所以与列表分开。 */
export function useBackgroundTasks() {
  const targetId = useApp((s) => s.selectedTargetId)
  const threadId = useApp((s) => s.selectedThreadId)
  const agent = useApp((s) => s.selectedAgent)
  const key = targetId ? sessionKey(targetId, agent) : ''
  const supported = useApp((s) => s.sessions[key]?.backgroundTasksSupported ?? AGENT_CAPABILITIES[agent].backgroundTasks)
  const tasks = useApp((s) => threadId ? s.sessions[key]?.state.threads[threadId]?.backgroundTasks : undefined)
  const ready = useApp((s) => {
    const session = s.sessions[key]
    return s.eventsConnected && !!threadId && !!session?.opened && !session.linkInterrupted && !!session.state.threads[threadId]
  })
  const refresh = useApp((s) => s.refreshBackgroundTasks)
  const stopTask = useApp((s) => s.stopBackgroundTask)
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set())

  // 打开会话或重连后补读一次，之后靠实时通知更新。
  useEffect(() => {
    if (supported && ready) void refresh()
  }, [supported, ready, refresh, key, threadId])

  const stop = async (id: string) => {
    setStopping((current) => new Set(current).add(id))
    try {
      await stopTask(id)
    } finally {
      setStopping((current) => {
        const next = new Set(current)
        next.delete(id)
        return next
      })
    }
  }

  return { tasks: (supported && tasks) || NO_TASKS, ready, stopping, stop, showTurnHint: agent === 'claude' }
}

/** 停止当前轮次不会结束后台任务，只能在这里逐个停止。 */
export function BackgroundTaskList({ tasks, ready, stopping, onStop, showTurnHint }: {
  tasks: readonly BackgroundTaskView[]
  ready: boolean
  stopping: ReadonlySet<string>
  onStop: (id: string) => void
  showTurnHint: boolean
}) {
  return (
    <>
      {showTurnHint && <p className="mb-2 text-xs text-qn-muted">{t('停止当前轮次不会结束后台任务。')}</p>}
      <ul>
        {backgroundTaskRows(tasks).map(({ task, depth }) => {
          const progress = backgroundTaskProgressLabel(task)
          return <li key={task.id} className={['', 'pl-3', 'pl-6', 'pl-9'][Math.min(depth, 3)]}>
            <div className="qn-queue-item">
              <LoadingIcon size={13} />
              <Badge>{backgroundTaskTypeLabel(task.type)}</Badge>
              <div className="min-w-0 flex-1 py-2 wrap-anywhere">
                <p>{task.description || task.id}</p>
                {progress && <p className="text-xs text-qn-muted">{progress}</p>}
              </div>
              <Button variant="ghost" className="qn-icon-button shrink-0"
                aria-label={t('停止任务 {name}', { name: task.description || task.id })}
                disabled={!ready || stopping.has(task.id)} onClick={() => onStop(task.id)}>
                <Square size={13} fill="currentColor" aria-hidden />
              </Button>
            </div>
          </li>
        })}
      </ul>
    </>
  )
}
