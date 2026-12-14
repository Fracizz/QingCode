type TranscriptChange = { path: string; kind: 'add' | 'update'; diff?: string; authoritativeDiff?: true }

/** CLI 有时把实际图片的编号也写进正文；最多剥离与真实图片数相符的一组前缀。 */
export function withoutTerminalImageMarkers(body: string, images: number): string {
  if (!images) return body
  const marker = /\s*\[Image #\d+\]\s*/uy
  for (let index = 0; index < images; index++) {
    if (!marker.test(body)) return body
  }
  return body.slice(marker.lastIndex)
}

// Claude CLI 2.1.341 粘贴时会去掉零宽空格。短消息核对与目标机的长消息摘要须采用同一规则。
export function normalizeTerminalPrompt(text: string): string {
  return text.replace(/\r\n?/gu, '\n').replaceAll('\u200b', '').trim()
}

/** Claude 终端聊天视图所需的数据。每条 id 在同一份记录中稳定，工具结果以 toolId 配对。 */
export type TerminalTranscriptEntry = { id: string } & (
  | {
      kind: 'user'; text: string; imageCount?: number; images?: string[]; sentAt?: number; bodyDigest?: string
      promptSource?: 'queued' | 'typed'
      /** Claude 把这条输入交给了进行中的轮次。 */
      steering?: 'currentTurn'
    }
  | { kind: 'assistant' | 'thinking'; text: string; messageId?: string; model?: string; completedAtMs?: number }
  | {
      kind: 'tool'; toolId: string; name: string; command?: string; cwd?: string; change?: TranscriptChange
      /** TodoWrite 的完整清单，供聊天视图显示任务进度。 */
      todos?: { step: string; status: 'pending' | 'inProgress' | 'completed' }[]
    }
  | {
      kind: 'toolResult'
      toolId: string
      text: string
      failed?: true
      interrupted?: true
      background?: true
      /** 只读展示 CLI 已收到的回答，不作为新一轮提交的依据。 */
      answers?: { question: string; answer: string }[]
      exitCode?: number
      change?: TranscriptChange
    }
  | { kind: 'modelSwitch'; model: string }
  | { kind: 'effortSwitch'; effort: string }
  | { kind: 'compaction' | 'interruption' }
  /** CLI 在 API 失败时写入的合成回复（以 API Error 开头）。 */
  | { kind: 'apiError'; text: string }
)

/** 父子关系仅来自已绑定的 Claude 会话。工具发起记录和后台完成记录可以分批到达。 */
export type TerminalSubagent = {
  id: string
  parentId?: string
  toolId?: string
  name: string
  description: string
  status: 'working' | 'completed' | 'failed' | 'unknown'
  startedAt?: number
  updatedAt?: number
  result?: string
  activity: {
    id: string
    tool: string
    summary?: string
    status: 'working' | 'completed' | 'failed'
  }[]
}

export type TerminalTranscriptPage = {
  /** 快照无读数或压缩后为 null。无变化的增量和旧服务省略此字段。 */
  tokenUsage?: {
    last: { totalTokens: number; inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number; outputTokens: number }
    modelContextWindow: number | null
    estimated: true
  } | null
  /** 增量页中的唯一入队正文摘要。多条或无法识别时为 null，不进入聊天记录。 */
  enqueueDigest?: string | null
  /** 入队正文开头的 CLI 图片占位（`[Image #N]`）个数。仅在唯一入队正文以图片开头时提供。 */
  enqueueImages?: number
  /** 去掉开头图片占位后的正文摘要；只有图片时为 null。与 enqueueImages 同时出现。 */
  enqueueTextDigest?: string | null
  /** after 尚未读到文件尾，或末尾有未完成的行，不能作为投递核对起点。 */
  incompleteTail?: true
  /** 子任务独立于主会话向前推进。版本相同时省略快照，变化时整组替换。 */
  subagentCursor?: string
  subagents?: TerminalSubagent[]
  entries: TerminalTranscriptEntry[]
  /** 向前翻页的游标。 */
  before?: string
  /** 快照或增量的后续读取位置。 */
  after?: string
  /** 游标已失效，使用本页替换已加载的记录。 */
  reset?: boolean
  unavailable?: boolean
}
