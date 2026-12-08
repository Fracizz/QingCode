import type { TermInfo } from '@qn/protocol'
import { agentShiftEnterSequence } from './terminalAttachments'

export type TerminalKeyAction = 'newline' | 'copy' | 'paste' | 'search' | 'clear'

type TerminalKeyEvent = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'isComposing'>

export type TerminalKeyContext = {
  /** macOS 用 ⌘ 作主修饰键，其他平台用 Ctrl。 */
  mac: boolean
  hasSelection: boolean
  /** 前台是 Agent 或全屏 TUI；普通 Shell 中 Shift+Enter 保持发送回车。 */
  agentForeground: boolean
}

/**
 * 终端内快捷键（对齐 rust 归档分支）：
 * - Ctrl/⌘+Enter 换行；Shift+Enter 仅在 Agent / TUI 前台时换行。
 * - 有选区时 Ctrl/⌘+C 复制，否则 Ctrl+C 照常中断；Ctrl/⌘+Shift+C 只复制、从不中断。
 * - Ctrl/⌘+V、Ctrl/⌘+Shift+V、Shift+Insert 粘贴系统剪贴板（含文件与截图）。
 * - Ctrl/⌘+F、Ctrl/⌘+Shift+F 查找；Ctrl/⌘+Shift+K 清屏。
 * 返回 null 时交给 xterm 按原样发给程序。
 */
export function terminalKeyAction(event: TerminalKeyEvent, context: TerminalKeyContext): TerminalKeyAction | null {
  if (event.isComposing || event.altKey) return null
  const mod = event.ctrlKey || event.metaKey
  const platformMod = context.mac ? event.metaKey : event.ctrlKey
  if (event.key === 'Enter') {
    if (mod && !event.shiftKey) return 'newline'
    if (event.shiftKey && !mod && context.agentForeground) return 'newline'
    return null
  }
  if (event.key === 'Insert') return event.shiftKey && !mod ? 'paste' : null
  if (!mod) return null
  const key = event.key.toLowerCase()
  if (key === 'v' && (platformMod || event.shiftKey)) return 'paste'
  // macOS 的 Ctrl+C 始终用于中断，有选区时也不复制。
  if (key === 'c' && (event.shiftKey || (platformMod && context.hasSelection))) return 'copy'
  // macOS 的 Ctrl+F 是 Shell 的光标右移，只拦截 ⌘F。
  if (key === 'f' && (platformMod || event.shiftKey)) return 'search'
  if (key === 'k' && event.shiftKey) return 'clear'
  return null
}

/**
 * 换行输入：Agent 终端按各 CLI 的绑定发送（见 agentShiftEnterSequence）；
 * 其他终端发送 LF（等价 Ctrl+J），不附带提交用的 CR。
 */
export function terminalNewlineSequence(agent: TermInfo['agent']): string {
  return agent ? agentShiftEnterSequence(agent.kind) : '\n'
}

export type TerminalForegroundSignals = {
  alternateBuffer: boolean
  mouseTracking: boolean
  focusReporting: boolean
  /** 程序通过 OSC 0/2 设置的窗口标题 */
  title: string
}

// Claude Code 标题以 ✳ 或转圈字符开头；braille 转圈常见于 Codex 等 CLI。
const AGENT_TITLE_RE = /^[⠀-⣿✢✳✶✻✽]|\b(?:claude|codex|opencode)\b/i

/**
 * 普通终端里手动运行的 Agent / TUI：程序主动开启的备用屏、鼠标上报、焦点上报是强信号，
 * 其次看窗口标题。宁可漏判，也不把 LF 发给普通 Shell。
 */
export function isTerminalAgentForeground(signals: TerminalForegroundSignals): boolean {
  if (signals.alternateBuffer || signals.mouseTracking || signals.focusReporting) return true
  return AGENT_TITLE_RE.test(signals.title.trim())
}
