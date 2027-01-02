import { backgroundTaskKey, type BackgroundTaskView, type ItemView, type TerminalBackgroundTask } from '@qn/codex-client'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { BackgroundTasksState } from '../../components/backgroundTasksState'

/**
 * 终端聊天的后台任务。任务由 CLI 管理：空闲时可在这里停止，运行中、终端留有输入或目标版本较旧时需到终端操作。
 * onStop 由控制器经 CLI 的 /tasks 面板停止一项，收到结束通知才返回 true。
 */
export function useTerminalBackgroundTasks({ tasks, items, sessionId, processStartedAt, connected, turnRunning, onTerminal, onStop }: {
  tasks: readonly TerminalBackgroundTask[] | undefined
  items: ItemView[] | undefined
  sessionId: string
  processStartedAt: number
  connected: boolean
  turnRunning: boolean
  onTerminal: () => void
  onStop?: (id: string) => Promise<boolean>
}): BackgroundTasksState | null {
  // 任务随 CLI 进程退出，续接会话时记录里可能留有上个进程未结束的任务。
  const running = useMemo(() => (tasks ?? []).filter(({ startedAt }) => startedAt === undefined || startedAt >= processStartedAt),
    [tasks, processStartedAt])
  const [selected, setSelected] = useState<BackgroundTaskView | null>(null)
  // 停止期间 CLI 面板开着，聊天暂不可写，仍按正在停止显示。
  const [stoppingId, setStoppingId] = useState<string | null>(null)
  const inFlight = useRef(false)
  useEffect(() => setSelected(null), [sessionId])
  if (!running.length && !selected) return null
  const selectedKey = selected ? backgroundTaskKey(selected) : null
  const stopTask = async ({ id }: BackgroundTaskView) => {
    if (!onStop || inFlight.current) return false
    inFlight.current = true
    setStoppingId(id)
    try {
      return await onStop(id)
    } finally {
      inFlight.current = false
      setStoppingId(null)
    }
  }
  return {
    tasks: running, items, scope: sessionId, agent: 'claude', connected, turnRunning, selectedKey,
    // 详情打开时任务结束，仍保留最后一次内容。
    selectedTask: running.find((task) => backgroundTaskKey(task) === selectedKey) ?? selected ?? undefined,
    choose: setSelected, stopping: ({ id }) => id === stoppingId, busy: stoppingId !== null, onTerminal,
    ...(onStop || stoppingId ? { stopTask } : {}),
  }
}
