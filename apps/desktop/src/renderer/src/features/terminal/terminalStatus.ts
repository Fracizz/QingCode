// 终端里 Agent 的运行状态（CLI 经 OSC 7501 自报，或按输出节奏推断）与输出中发现的本地服务地址：
// 标签栏、侧栏与预览入口共用的纯逻辑。
import type { TermAgentStatus } from '@qn/protocol'
import { t } from '@qn/codex-client'

/** 标签栏状态标记：working 转圈，blocked 提醒，done 在看过之前提示结果，error 一直提示。 */
export type TerminalStatusMark = 'working' | 'blocked' | 'done' | 'error' | null

export function terminalStatusMark(status: TermAgentStatus | undefined, active: boolean, seen = false): TerminalStatusMark {
  switch (status?.state) {
    case 'working': return 'working'
    case 'blocked': return 'blocked'
    case 'done': return active || seen ? null : 'done'
    case 'error': return 'error'
    default: return null
  }
}

/** 状态的说明文字；CLI 自报的一行说明放在后面。 */
export function terminalStatusLabel(status: TermAgentStatus | undefined): string | null {
  if (!status) return null
  const base = status.state === 'working' ? t('运行中')
    : status.state === 'blocked'
      ? status.kind === 'permission' ? t('等待审批') : status.kind === 'auth' ? t('需要登录') : t('等待回答')
      : status.state === 'done' ? t('已完成')
        : status.state === 'error' ? t('出错')
          : null
  if (!base) return null
  const msg = status.msg?.trim()
  return msg ? t('{label}：{message}', { label: base, message: msg }) : base
}

/**
 * 侧栏行首状态：审批与提问沿用对话里的待处理图标，登录提示按需要回答处理；
 * 一轮完成后、终端被看到之前与对话一样显示「有新结果」。
 */
export function terminalThreadStatus(status: TermAgentStatus | undefined, seen = false): 'running' | 'pending' | 'input' | 'failed' | 'unread' | null {
  switch (status?.state) {
    case 'working': return 'running'
    case 'blocked': return status.kind === 'permission' ? 'pending' : 'input'
    case 'done': return seen ? null : 'unread'
    case 'error': return 'failed'
    default: return null
  }
}

/**
 * 终端里的 Agent 是否在运行，与侧栏行首转圈一致：没有待处理或未读结果时，按输出节奏的忙闲兜底。
 * 项目行的状态点据此在收起或带目标标签时提示「有运行中的对话」。
 */
export function isTerminalRunning(status: TermAgentStatus | undefined, busy: boolean | undefined): boolean {
  const mark = terminalThreadStatus(status, true)
  return mark === 'running' || (mark === null && busy === true)
}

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
