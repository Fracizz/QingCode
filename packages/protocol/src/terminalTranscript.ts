type TranscriptChange = { path: string; kind: 'add' | 'update'; diff?: string; authoritativeDiff?: true }
/** 命令改动的文件，由 CLI 在命令结束后统计。 */
type TranscriptFileChange = { path: string; kind: 'add' | 'update' | 'delete'; diff?: string; authoritativeDiff?: true }

/** CLI 有时把实际图片的编号也写进正文；最多剥离与真实图片数相符的一组前缀。 */
export function withoutTerminalImageMarkers(body: string, images: number): string {
  if (!images) return body
  const marker = /\s*\[Image #\d+\]\s*/uy
  for (let index = 0; index < images; index++) {
    if (!marker.test(body)) return body
  }
  return body.slice(marker.lastIndex)
}

/** 去掉零宽空格、BOM、双向控制符等不可见字符。Claude CLI 粘贴时会删除它们。 */
export function withoutInvisibleCharacters(text: string): string {
  return text.replace(/\p{Default_Ignorable_Code_Point}/gu, '')
}

/**
 * 核对已提交正文用的形式，只比较可见字符，不用于显示。Claude CLI 2.1.347 粘贴时把制表符换成四个空格、
 * 删除不可见字符、把行分隔符换成换行。空白在写回车前已按屏幕回显核对，这里的差异不代表内容有误。
 * 短消息核对与目标机的长消息摘要须采用同一规则。
 */
export function normalizeTerminalPrompt(text: string): string {
  return withoutInvisibleCharacters(text).replace(/\s+/gu, '')
}

/** Claude 终端聊天视图所需的数据。每条 id 在同一份记录中稳定，工具结果以 toolId 配对。 */
export type TerminalTranscriptEntry = { id: string } & (
  | {
      kind: 'user'; text: string; imageCount?: number; images?: string[]; sentAt?: number; bodyDigest?: string
      /** 多图消息中各图片文件的名称（不含目录），与图片顺序一致。 */
      imageNames?: string[]
      promptSource?: 'queued' | 'typed'
      /** A verified replacement or steer that started a new turn. */
      sendMode?: 'insert' | 'steer'
      /** Claude 把这条输入交给了进行中的轮次。 */
      steering?: 'currentTurn'
    }
  | { kind: 'recap'; text: string }
  | { kind: 'assistant' | 'thinking'; text: string; messageId?: string; model?: string; completedAtMs?: number }
  | {
      kind: 'tool'; toolId: string; name: string; command?: string; cwd?: string; change?: TranscriptChange
      /** 发起调用的时间（目标机毫秒时间戳）。旧 daemon 不返回。 */
      at?: number
      /** 读取的文件、搜索的内容等操作对象，命令和改文件除外。旧 daemon 不返回。 */
      target?: string
      /** 模型给命令写的简短说明。 */
      description?: string
      /** ExitPlanMode 提交或写入计划文件的完整计划（Markdown），供审批卡片展示。 */
      plan?: string
      /** TodoWrite 的完整清单，供聊天视图显示任务进度。 */
      todos?: { step: string; status: 'pending' | 'inProgress' | 'completed' }[]
    }
  | {
      kind: 'toolResult'
      toolId: string
      text: string
      /** 收到结果的时间（目标机毫秒时间戳）。旧 daemon 不返回。 */
      at?: number
      failed?: true
      interrupted?: true
      background?: true
      /** 只读展示 CLI 已收到的回答，不作为新一轮提交的依据。 */
      answers?: { question: string; answer: string }[]
      exitCode?: number
      change?: TranscriptChange
      fileChanges?: TranscriptFileChange[]
      /** 命令已转入后台，结束情况由 taskEnds 另行通知。 */
      backgroundTask?: { id: string; startedAt?: number }
    }
  | { kind: 'modelSwitch'; model: string }
  | { kind: 'effortSwitch'; effort: string }
  /** Context size around the compaction. Older CLIs and daemons omit it. */
  | { kind: 'compaction'; tokens?: { before: number; after: number } }
  | { kind: 'interruption' }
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

/** 后台任务的结束通知。没有退出码时不能推断命令成功。 */
export type TerminalTaskEnd = { id: string; status: 'completed' | 'failed' | 'stopped'; exitCode?: number }

export type TerminalTranscriptPage = {
  /** 本页范围内的后台任务结束通知，可能重复，不进入聊天记录。 */
  taskEnds?: TerminalTaskEnd[]
  /** 快照无读数或压缩后为 null。无变化的增量和旧服务省略此字段。 */
  tokenUsage?: {
    last: { totalTokens: number; inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number; outputTokens: number }
    modelContextWindow: number | null
    /** CLI 触发自动压缩的窗口，占用百分比以它为准。缺省时按模型窗口计算。 */
    autoCompactWindow?: number
    estimated: true
  } | null
  /** 增量页中的唯一入队正文摘要。多条或无法识别时为 null，不进入聊天记录。 */
  enqueueDigest?: string | null
  /** 入队正文开头的 CLI 图片占位（`[Image #N]`）个数。仅在唯一入队正文以图片开头时提供。 */
  enqueueImages?: number
  /** 去掉开头图片占位后的正文摘要；只有图片时为 null。与 enqueueImages 同时出现。 */
  enqueueTextDigest?: string | null
  /**
   * 增量页中 CLI 把尚未处理的排队输入整体退回输入框（停止或用户取回）。
   * all：本页最后一次入队也已退回；earlier：退回之后又有新的入队。
   */
  queuePopped?: 'all' | 'earlier'
  /** 增量页中出现回退或撤回后重发：从这条已加载的记录起（含）到本页之前的内容已不在当前对话里。 */
  rewindFrom?: string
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
