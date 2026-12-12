import type { TerminalTranscriptPage } from './terminalTranscript'
import type { TermAgentStatus } from './workspace'

type Binding = { termId: string; sessionId: string; projectRoot?: string }

export type TerminalChatReadParams = Binding & { before?: string; after?: string }
export type TerminalChatReadResult = TerminalTranscriptPage & {
  status?: TermAgentStatus
  /** 主会话最近上报的模型。未返回时不能据默认项推断。 */
  model?: string
  /** 旧服务仅接受四个固定别名。 */
  modelIds?: boolean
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

/** 只允许单个模型标识符，包括提供方前缀、版本和长上下文后缀。 */
export function isTerminalModelId(value: string): boolean {
  return value.length <= 256 && /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]*(?:\[1[mM]\])?$/u.test(value)
}

export function isTerminalChatCommand(text: string, modelIds = true): boolean {
  if (text.startsWith('/model ')) {
    const id = text.slice('/model '.length)
    return modelIds ? isTerminalModelId(id) : /^(?:sonnet|opus|haiku|default)$/u.test(id)
  }
  return CLAUDE_TERMINAL_COMMANDS.some((name) => text === '/' + name) ||
    /^\/compact [^\x00-\x1f\x7f-\x9f]+$/u.test(text)
}
