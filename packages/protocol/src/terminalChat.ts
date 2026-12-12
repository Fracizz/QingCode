import type { TerminalTranscriptPage } from './terminalTranscript'
import type { TermAgentStatus } from './workspace'

type Binding = { termId: string; sessionId: string; projectRoot?: string }

export type TerminalChatReadParams = Binding & { before?: string; after?: string }
export type TerminalChatReadResult = TerminalTranscriptPage & {
  status?: TermAgentStatus
  writable: boolean
  revision: string
  /** 已由 UserPromptSubmit 确认的最近一次聊天发送。 */
  submitted?: string
}

/** 每一步都消费上一步返回的版本。切会话、终端插入输入或重复提交时失效。 */
export type TerminalChatInputParams = Binding & {
  revision: string
  action: 'command' | 'paste' | 'image' | 'submit' | 'stop'
  text?: string
  sendId: string
}
export type TerminalChatInputResult = { revision: string }

/** 只允许用户显式发起的单行 CLI 命令。认证、Shell 和任意按键不能走这个入口。 */
export const CLAUDE_TERMINAL_COMMANDS = ['model', 'permissions', 'compact', 'context', 'cost', 'usage', 'status', 'plan', 'help'] as const

export function isTerminalChatCommand(text: string): boolean {
  return CLAUDE_TERMINAL_COMMANDS.some((name) => text === '/' + name) ||
    /^\/model (?:sonnet|opus|haiku|default)$/u.test(text) ||
    /^\/compact [^\x00-\x1f\x7f-\x9f]+$/u.test(text)
}
