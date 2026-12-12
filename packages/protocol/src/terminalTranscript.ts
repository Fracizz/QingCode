type TranscriptChange = { path: string; kind: 'add' | 'update'; diff?: string; authoritativeDiff?: true }

/** Claude 终端聊天视图所需的数据。每条 id 在同一份记录中稳定，工具结果以 toolId 配对。 */
export type TerminalTranscriptEntry = { id: string } & (
  | { kind: 'user'; text: string; imageCount?: number; sentAt?: number }
  | { kind: 'assistant' | 'thinking'; text: string; messageId?: string; model?: string }
  | { kind: 'tool'; toolId: string; name: string; command?: string; cwd?: string; change?: TranscriptChange }
  | {
      kind: 'toolResult'
      toolId: string
      text: string
      failed?: true
      interrupted?: true
      exitCode?: number
      change?: TranscriptChange
    }
  | { kind: 'modelSwitch'; model: string }
  | { kind: 'effortSwitch'; effort: string }
  | { kind: 'compaction' | 'interruption' }
)

export type TerminalTranscriptPage = {
  entries: TerminalTranscriptEntry[]
  /** 向前翻页的游标。 */
  before?: string
  /** 快照或增量的后续读取位置。 */
  after?: string
  /** 游标已失效，使用本页替换已加载的记录。 */
  reset?: boolean
  unavailable?: boolean
}
