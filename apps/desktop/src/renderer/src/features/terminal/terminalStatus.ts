// 终端里 Agent 的运行状态（CLI 经 OSC 7501 自报，或按输出节奏推断）与输出中发现的本地服务地址：
// 标签栏、侧栏与预览入口共用的纯逻辑。
import type { TermAgentStatus } from '@qn/protocol'
import { t, terminalThreadStatus } from '@qn/codex-client'

/** 标签栏状态标记：working 转圈，waiting 表示本轮已结束、在等后台任务，blocked 提醒，done 在看过之前提示结果，error 一直提示。 */
export type TerminalStatusMark = 'working' | 'waiting' | 'blocked' | 'done' | 'error' | null

export function terminalStatusMark(status: TermAgentStatus | undefined, active: boolean, seen = false): TerminalStatusMark {
  // 是否在等后台任务与侧栏共用判定。
  const activity = terminalThreadStatus(status)
  if (activity === 'running') return 'working'
  if (activity === 'waiting') return 'waiting'
  switch (status?.state) {
    case 'blocked': return 'blocked'
    case 'done': return active || seen ? null : 'done'
    case 'error': return 'error'
    default: return null
  }
}

// 说明文字、行首状态与运行判定与手机对话列表共用，实现在 codex-client。
export { isTerminalEngaged, isTerminalRunning, terminalStatusLabel, terminalThreadStatus } from '@qn/codex-client'

/** 地址按出现顺序保留最近 5 个，重复出现的移到最后。 */
export function rememberTerminalUrl(urls: readonly string[] | undefined, url: string): string[] {
  return [...(urls ?? []).filter((item) => item !== url), url].slice(-5)
}
