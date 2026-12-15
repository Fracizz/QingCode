import { backgroundTaskKey, type BackgroundTaskView, type ItemView, type TerminalBackgroundTask } from '@qn/codex-client'
import { useEffect, useMemo, useState } from 'react'
import type { BackgroundTasksState } from '../../components/BackgroundTasksPanel'

/** 终端聊天的后台任务。由 CLI 管理，这里只读，停止需到终端操作。 */
export function useTerminalBackgroundTasks({ tasks, items, sessionId, processStartedAt, connected, onTerminal }: {
  tasks: readonly TerminalBackgroundTask[] | undefined
  items: ItemView[] | undefined
  sessionId: string
  processStartedAt: number
  connected: boolean
  onTerminal: () => void
}): BackgroundTasksState | null {
  // 任务随 CLI 进程退出，续接会话时记录里可能留有上个进程未结束的任务。
  const running = useMemo(() => (tasks ?? []).filter(({ startedAt }) => startedAt === undefined || startedAt >= processStartedAt),
    [tasks, processStartedAt])
  const [selected, setSelected] = useState<BackgroundTaskView | null>(null)
  useEffect(() => setSelected(null), [sessionId])
  if (!running.length && !selected) return null
  const selectedKey = selected ? backgroundTaskKey(selected) : null
  return {
    tasks: running, items, scope: sessionId, agent: 'claude', connected, selectedKey,
    // 详情打开时任务结束，仍保留最后一次内容。
    selectedTask: running.find((task) => backgroundTaskKey(task) === selectedKey) ?? selected ?? undefined,
    choose: setSelected, stopping: () => false, onTerminal,
  }
}
