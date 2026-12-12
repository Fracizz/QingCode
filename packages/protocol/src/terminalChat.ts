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
  action: 'paste' | 'image' | 'submit' | 'stop'
  text?: string
  sendId: string
}
export type TerminalChatInputResult = { revision: string }
