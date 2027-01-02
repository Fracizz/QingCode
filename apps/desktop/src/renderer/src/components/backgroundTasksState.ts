import type { AgentKind, BackgroundTaskView, ItemView } from '@qn/codex-client'

/** 主聊天与终端聊天共用的后台任务状态。手机端也引用，单独放置以免带入桌面 store。 */
export type BackgroundTasksState = {
  tasks: BackgroundTaskView[]
  items: ItemView[] | undefined
  scope: string
  agent: AgentKind
  connected: boolean
  /** 当前轮次仍在运行。 */
  turnRunning: boolean
  selectedKey: string | null
  selectedTask: BackgroundTaskView | undefined
  choose: (task: BackgroundTaskView | null) => void
  stopping: (task: BackgroundTaskView) => boolean
  stopTask?: (task: BackgroundTaskView) => Promise<boolean>
  /** 正在停止另一项，一次只能停止一项时暂不接受新的停止。 */
  busy?: boolean
  /** 任务由终端里的 CLI 管理，不能在这里停止时提供前往终端的入口。 */
  onTerminal?: () => void
}
