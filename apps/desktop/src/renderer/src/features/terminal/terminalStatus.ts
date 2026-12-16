// 终端里 Agent 的运行状态（CLI 经 OSC 7501 自报，或按输出节奏推断）与输出中发现的本地服务地址：
// 标签栏、侧栏与预览入口共用的纯逻辑。
import type { TermAgentStatus } from '@qn/protocol'
import { t, terminalThreadStatus } from '@qn/codex-client'

/** 标签栏状态标记：working 转圈，blocked 提醒，done 在看过之前提示结果，error 一直提示。 */
export type TerminalStatusMark = 'working' | 'blocked' | 'done' | 'error' | null

export function terminalStatusMark(status: TermAgentStatus | undefined, active: boolean, seen = false): TerminalStatusMark {
  // 后台任务仍在运行时同样转圈，判定与侧栏共用。
  if (terminalThreadStatus(status) === 'running') return 'working'
  switch (status?.state) {
    case 'blocked': return 'blocked'
    case 'done': return active || seen ? null : 'done'
    case 'error': return 'error'
    default: return null
  }
}

// 说明文字、行首状态与运行判定与手机对话列表共用，实现在 codex-client。
export { isTerminalRunning, terminalStatusLabel, terminalThreadStatus } from '@qn/codex-client'

/** 0.0.0.0 是监听全部地址，浏览器里按本机回环访问。 */
export function terminalPreviewUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.hostname !== '0.0.0.0') return parsed.href
    parsed.hostname = 'localhost'
    return parsed.href
  } catch {
    return url
  }
}

/** 地址按出现顺序保留最近 5 个，重复出现的移到最后。 */
export function rememberTerminalUrl(urls: readonly string[] | undefined, url: string): string[] {
  return [...(urls ?? []).filter((item) => item !== url), url].slice(-5)
}

/** 预览入口上显示的简短地址。 */
export function terminalUrlLabel(url: string): string {
  try {
    const parsed = new URL(terminalPreviewUrl(url))
    const path = parsed.pathname === '/' ? '' : parsed.pathname
    return `${parsed.host}${path}`
  } catch {
    return url
  }
}
