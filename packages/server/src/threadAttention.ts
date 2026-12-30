import fs from 'node:fs'
import path from 'node:path'
import {
  AGENT_CAPABILITIES, agentInteractionFields, asyncQuestionId, isAgentKind, mcpFormFields, parseAsyncQuestionReply,
  type AgentKind, type DismissedQuestions, type JsonRpcId, type ThreadAttentionEntry, type ThreadAttentionEvent,
} from '@qn/protocol'
import { isRecord } from './agentV2'
import { AgentHostError } from './agentHost'

type Address = Pick<ThreadAttentionEntry, 'agent' | 'threadId'>
type AttentionRecord = Address & { failedAt?: number
  /** failedAt 来自进程意外退出，而不是 Agent 报错。 */
  interrupted?: true
  archived?: true; questions: Record<string, number>
  /** 用户关闭的异步题，重启或重放后不再出现。 */
  dismissed?: Record<string, number> }
type Interaction = { threadId: string; turnId?: string; question: boolean; at: number }
type ReadCodexTurns = (threadId: string, cursor: string | null, limit: number) => Promise<unknown>
const MAX_THREADS = 500
const MAX_QUESTIONS = 64
const MAX_SEEN = 4000
const MAX_HISTORY_PAGES = 256
const keyOf = (agent: AgentKind, threadId: string) => JSON.stringify([agent, threadId])
const validTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0

function recordTime(record: AttentionRecord): number {
  return Math.max(record.failedAt ?? 0, ...Object.values(record.questions), ...Object.values(record.dismissed ?? {}))
}

function readQuestions(value: unknown): Record<string, number> {
  return isRecord(value)
    ? Object.fromEntries(Object.entries(value).filter((pair): pair is [string, number] => validTime(pair[1])).slice(0, MAX_QUESTIONS))
    : {}
}

function questionRequest(method: string, params: Record<string, unknown>): boolean {
  if (method === 'item/tool/requestUserInput') return Array.isArray(params.questions) && params.questions.some((question) =>
    isRecord(question) && typeof question.question === 'string' && !!question.question)
  return method === 'mcpServer/elicitation/request' && !!mcpFormFields(params)?.length
}

function questionIds(item: unknown): string[] {
  if (!isRecord(item) || item.type !== 'agentMessage' || typeof item.id !== 'string' || !Array.isArray(item.questions)) return []
  const id = item.id
  return item.questions.slice(0, MAX_QUESTIONS).flatMap((question: unknown, index) =>
    isRecord(question) && typeof question.title === 'string' && question.title.trim() ? [asyncQuestionId(id, index)] : [])
}

function userMessageText(item: Record<string, unknown>): string {
  const text = Array.isArray(item.content) ? item.content.flatMap((part: unknown) =>
    isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n') : ''
  return text || (typeof item.text === 'string' ? item.text : '')
}

function answerIds(item: unknown): string[] {
  if (!isRecord(item) || item.type !== 'userMessage') return []
  return parseAsyncQuestionReply(userMessageText(item))?.map(({ questionItemId }) => questionItemId) ?? []
}

/** 异步提问不阻塞对话，用户改发普通消息就是跳过了此前未答的题，不能一直挂在待处理里。 */
function plainUserMessage(item: unknown): item is Record<string, unknown> {
  return isRecord(item) && item.type === 'userMessage' && !parseAsyncQuestionReply(userMessageText(item))
}

/** 待办只保存问题标识与时间，实时审批仍以 Agent 的请求生命周期为准。 */
export class ThreadAttention {
  private readonly file: string
  private readonly durable = new Map<string, AttentionRecord>()
  private readonly interactions: Record<AgentKind, Map<JsonRpcId, Interaction>> = { codex: new Map(), claude: new Map(), pi: new Map() }
  private readonly seen = new Set<string>()
  private readonly temporary = new Set<string>()
  private readonly archived = new Set<string>()
  private readonly recentlyTracked = new Set<string>()
  private readonly historyChecks = new Map<string, Map<string, number | null>>()
  /** 正在提交的回答，按连接和请求标识等待 Agent 应答。 */
  private readonly submissions = new Map<string, Address & { ids: string[] }>()
  /** Agent 已受理、还没回显的回答。暂不计入待答，本轮结束仍未回显则恢复。 */
  private readonly accepted = new Map<string, Set<string>>()
  private lastFailureAt = 0

  constructor(
    stateDir: string,
    private readonly publish: (event: ThreadAttentionEvent) => void,
    private readonly log: (message: string) => void,
    private readonly now: () => number = Date.now,
    private readonly readCodexTurns?: ReadCodexTurns,
  ) {
    this.file = path.join(stateDir, 'thread-attention.json')
    try {
      const records: unknown = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (!Array.isArray(records)) return
      for (const record of records.slice(0, MAX_THREADS)) {
        if (!isRecord(record) || !isAgentKind(record.agent) || typeof record.threadId !== 'string' || !record.threadId) continue
        const questions = readQuestions(record.questions)
        const dismissed = readQuestions(record.dismissed)
        const key = keyOf(record.agent, record.threadId)
        const failedAt = validTime(record.failedAt) ? record.failedAt : undefined
        if (failedAt !== undefined) this.lastFailureAt = Math.max(this.lastFailureAt, failedAt)
        if (record.archived === true) this.archived.add(key)
        this.durable.set(key, { agent: record.agent, threadId: record.threadId, questions, failedAt,
          ...(record.interrupted === true && failedAt !== undefined ? { interrupted: true } : {}),
          ...(Object.keys(dismissed).length ? { dismissed } : {}),
          ...(record.archived === true ? { archived: true } : {}) })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log('待处理记录读取失败') // i18n-ignore: 仅进日志
    }
  }

  list(): ThreadAttentionEntry[] {
    const keys = new Map(this.durable)
    for (const agent of Object.keys(this.interactions).filter(isAgentKind)) {
      for (const { threadId } of this.interactions[agent].values()) {
        const key = keyOf(agent, threadId)
        if (!keys.has(key)) keys.set(key, { agent, threadId, questions: {} })
      }
    }
    return [...keys.values()].flatMap(({ agent, threadId }) => {
      const entry = this.entry(agent, threadId)
      return entry ? [entry] : []
    }).sort((a, b) => b.at - a.at)
  }

  /** 异步提问可能已被另一端回答，同一对话里仍有其他题不能证明这道题仍有效。 */
  questionPending(agent: AgentKind, threadId: string, id: string): boolean {
    const key = keyOf(agent, threadId)
    return !this.isArchived(key) && !this.historyChecks.has(key) && !this.accepted.get(key)?.has(id) &&
      Object.hasOwn(this.durable.get(key)?.questions ?? {}, id)
  }

  dismissed(): DismissedQuestions[] {
    return [...this.durable.values()].flatMap(({ agent, threadId, dismissed }) =>
      dismissed ? [{ agent, threadId, dismissed: Object.keys(dismissed) }] : [])
  }

  /** 关闭异步题只影响界面，不向 Agent 发送内容，也不占用新的一轮。 */
  dismiss(agent: AgentKind, threadId: string, ids: readonly string[]): void {
    if (!AGENT_CAPABILITIES[agent].asyncQuestions || !ids.length) return
    const changes = this.historyChecks.get(keyOf(agent, threadId))
    this.update(agent, threadId, (record) => {
      const dismissed = { ...record.dismissed }
      for (const id of ids) {
        delete record.questions[id]
        dismissed[id] = this.now()
        changes?.set(id, null)
      }
      record.dismissed = Object.fromEntries(Object.entries(dismissed).slice(-MAX_QUESTIONS))
      return true
    })
  }

  /** 记下客户端提交的回答，等 {@link replied} 确认 Agent 是否受理。 */
  submitting(agent: AgentKind, clientId: number, msg: Record<string, unknown>): void {
    if (!AGENT_CAPABILITIES[agent].asyncQuestions || (msg.method !== 'turn/steer' && msg.method !== 'turn/start') ||
      !isRecord(msg.params) || typeof msg.params.threadId !== 'string') return
    const ids = answerIds({ type: 'userMessage', content: msg.params.input })
    if (!ids.length) return
    this.submissions.set(JSON.stringify([agent, clientId, msg.id]), { agent, threadId: msg.params.threadId, ids })
    if (this.submissions.size > MAX_THREADS) this.submissions.delete(this.submissions.keys().next().value!)
  }

  replied(agent: AgentKind, clientId: number, msg: unknown): void {
    if (!this.submissions.size || !isRecord(msg)) return
    const request = JSON.stringify([agent, clientId, msg.id])
    const submission = this.submissions.get(request)
    if (!submission) return
    this.submissions.delete(request)
    const { threadId, ids } = submission
    const key = keyOf(agent, threadId)
    const waiting = ids.filter((id) => Object.hasOwn(this.durable.get(key)?.questions ?? {}, id))
    if ('error' in msg || !waiting.length) return
    this.accepted.set(key, new Set([...this.accepted.get(key) ?? [], ...waiting]))
    this.emit(agent, threadId)
  }

  observe(agent: AgentKind, msg: Record<string, unknown>): void {
    const { method, params, id } = msg
    if (typeof method !== 'string' || !isRecord(params)) return
    const requests = this.interactions[agent]
    if (method === 'serverRequest/resolved') {
      const requestId = params.requestId ?? params.id
      if (typeof requestId === 'string' || typeof requestId === 'number') {
        const request = requests.get(requestId)
        if (request && (typeof params.threadId !== 'string' || request.threadId === params.threadId)) {
          requests.delete(requestId)
          this.emit(agent, request.threadId)
        }
      }
      return
    }
    if (method === 'thread/started' && isRecord(params.thread) && params.thread.ephemeral === true && typeof params.thread.id === 'string') {
      this.temporary.add(keyOf(agent, params.thread.id))
      if (this.temporary.size > MAX_SEEN) this.temporary.delete(this.temporary.values().next().value!)
      return
    }
    const threadId = params.threadId ?? params.conversationId
    if (typeof threadId !== 'string' || !threadId) return
    const key = keyOf(agent, threadId)
    if (this.temporary.has(key)) return
    if ((typeof id === 'string' || typeof id === 'number') && agentInteractionFields(method)) {
      requests.set(id, { threadId, turnId: typeof params.turnId === 'string' ? params.turnId : undefined,
        question: questionRequest(method, params), at: this.now() })
      this.emit(agent, threadId)
      return
    }
    if (method === 'item/completed') {
      this.update(agent, threadId, (record) => this.readItem(record, params.item))
    } else if (method === 'turn/completed' && isRecord(params.turn)) {
      const turn = params.turn
      // 停止时撤回的引导不会回显，这些题要重新列为待答。
      const restored = this.accepted.delete(key)
      const removed = this.removeInteractions(agent, (request) => request.threadId === threadId && !!request.turnId && request.turnId === turn.id)
      const changed = this.update(agent, threadId, (record) => {
        let touched = false
        if (Array.isArray(turn.items)) for (const item of turn.items) touched = this.readItem(record, item) || touched
        if (turn.status === 'failed') {
          this.lastFailureAt = record.failedAt = Math.max(this.now(), this.lastFailureAt + 1)
          delete record.interrupted
          touched = true
        } else if (record.failedAt && (turn.status === 'completed' || turn.status === 'interrupted')) {
          delete record.failedAt
          delete record.interrupted
          touched = true
        }
        return touched
      })
      if (!changed && (removed.size || restored)) this.emit(agent, threadId)
    } else if (method === 'thread/reverted' && AGENT_CAPABILITIES[agent].asyncQuestions && this.readCodexTurns &&
      (this.recentlyTracked.has(key) || Object.keys(this.durable.get(key)?.questions ?? {}).length)) {
      void this.recheckQuestions(agent, threadId, this.readCodexTurns)
    } else if (method === 'thread/archived' || method === 'thread/unarchived') {
      const archiving = method === 'thread/archived'
      if (archiving === this.isArchived(key)) return
      if (archiving) {
        this.archived.add(key)
        if (this.archived.size > MAX_SEEN) this.archived.delete(this.archived.values().next().value!)
      } else this.archived.delete(key)
      const changed = this.update(agent, threadId, (record) => {
        if (!recordTime(record)) return false
        if (archiving) record.archived = true
        else delete record.archived
        return true
      })
      if (!changed) this.emit(agent, threadId)
    } else if (method === 'thread/deleted') {
      this.historyChecks.delete(key)
      this.recentlyTracked.delete(key)
      this.archived.delete(key)
      this.accepted.delete(key)
      const removed = this.removeInteractions(agent, (request) => request.threadId === threadId)
      if (this.durable.delete(key)) {
        this.save()
        this.emit(agent, threadId)
      } else if (removed.size) this.emit(agent, threadId)
    } else if (method === 'thread/closed') {
      if (this.removeInteractions(agent, (request) => request.threadId === threadId).size) this.emit(agent, threadId)
    }
  }

  clearFailure(agent: AgentKind, threadId: string, failedAt: number): void {
    this.update(agent, threadId, (record) => {
      if (record.failedAt !== failedAt) return false
      delete record.failedAt
      delete record.interrupted
      return true
    })
  }

  /** 进程意外退出，这一轮没有完成。沿用失败的已读规则，旧版客户端显示为失败。 */
  interrupted(agent: AgentKind, threadId: string): void {
    this.update(agent, threadId, (record) => {
      this.lastFailureAt = record.failedAt = Math.max(this.now(), this.lastFailureAt + 1)
      record.interrupted = true
      return true
    })
  }

  failureAt(agent: AgentKind, threadId: string): number | undefined {
    return this.durable.get(keyOf(agent, threadId))?.failedAt
  }

  private isArchived(key: string): boolean {
    return this.archived.has(key) || this.durable.get(key)?.archived === true
  }

  exited(agent: AgentKind, threads?: ReadonlySet<string>): void {
    const changed = this.removeInteractions(agent, request => !threads || threads.has(request.threadId))
    if (!threads && AGENT_CAPABILITIES[agent].asyncQuestions) {
      this.historyChecks.clear()
      this.submissions.clear()
      for (const key of this.accepted.keys()) changed.add((JSON.parse(key) as [AgentKind, string])[1])
      this.accepted.clear()
    }
    for (const threadId of changed) this.emit(agent, threadId)
  }

  private readItem(record: AttentionRecord, item: unknown): boolean {
    if (!AGENT_CAPABILITIES[record.agent].asyncQuestions) return false
    const questions = questionIds(item)
    const answers = answerIds(item)
    // 同一条用户消息可能随 turn/completed 再到一次，只在首次出现时清理，避免误删它之后才提的题。
    const firstSeen = plainUserMessage(item) && (typeof item.id !== 'string' || this.noteSeen(record, `user:${item.id}`))
    const skipped = firstSeen && Object.keys(record.questions).length > 0
    if (!questions.length && !answers.length && !skipped) return false
    const key = keyOf(record.agent, record.threadId)
    this.recentlyTracked.delete(key)
    this.recentlyTracked.add(key)
    if (this.recentlyTracked.size > MAX_THREADS) this.recentlyTracked.delete(this.recentlyTracked.values().next().value!)
    const changes = this.historyChecks.get(key)
    let touched = false
    if (skipped) {
      for (const id of Object.keys(record.questions)) changes?.set(id, null)
      record.questions = {}
      touched = true
    }
    for (const id of questions) {
      if (!this.noteSeen(record, id) || Object.hasOwn(record.questions, id) || Object.hasOwn(record.dismissed ?? {}, id)) continue
      const at = this.now()
      changes?.set(id, at)
      if (Object.keys(record.questions).length < MAX_QUESTIONS) {
        record.questions[id] = at
        touched = true
      }
    }
    for (const id of answers) {
      this.noteSeen(record, id)
      changes?.set(id, null)
      if (Object.hasOwn(record.questions, id)) {
        delete record.questions[id]
        touched = true
      }
    }
    return touched
  }

  /** 回退可能删掉问题，也可能只删掉它的回答。用公开历史重建，并把查询期间收到的通知盖在快照上。 */
  private async recheckQuestions(agent: AgentKind, threadId: string, read: ReadCodexTurns): Promise<void> {
    const key = keyOf(agent, threadId)
    const changes = new Map<string, number | null>()
    this.historyChecks.set(key, changes)
    const isCurrent = () => this.historyChecks.get(key) === changes
    const questions = new Map<string, number>()
    const answers = new Set<string>()
    const seenCursors = new Set<string>()
    let cursor: string | null = null
    let limit = 8
    try {
      for (;;) {
        if (!isCurrent()) return
        let page: unknown
        try {
          page = await read(threadId, cursor, limit)
        } catch (error) {
          if (!(error instanceof AgentHostError) || error.code !== 'agent_response_too_large' || limit === 1) throw error
          limit = Math.max(1, Math.floor(limit / 2))
          continue
        }
        if (!isCurrent()) return
        if (!isRecord(page) || !Array.isArray(page.data)) throw new Error()
        for (const turn of page.data) {
          if (!isRecord(turn) || !Array.isArray(turn.items) ||
              (turn.itemsView !== undefined && turn.itemsView !== 'full')) throw new Error()
          const at = validTime(turn.startedAt) ? turn.startedAt * 1000 : this.now()
          for (const item of turn.items) {
            if (plainUserMessage(item)) questions.clear()
            for (const id of questionIds(item)) if (!questions.has(id)) questions.set(id, at)
            for (const id of answerIds(item)) answers.add(id)
          }
        }
        if (page.nextCursor === null) break
        if (typeof page.nextCursor !== 'string' || !page.nextCursor || seenCursors.has(page.nextCursor) ||
          seenCursors.size >= MAX_HISTORY_PAGES - 1) throw new Error()
        seenCursors.add(page.nextCursor)
        cursor = page.nextCursor
      }
      for (const id of answers) questions.delete(id)
      for (const [id, at] of changes) {
        if (at === null) questions.delete(id)
        else questions.set(id, at)
      }
      this.update(agent, threadId, (record) => {
        for (const id of Object.keys(record.dismissed ?? {})) questions.delete(id)
        const retained = [...questions].map(([id, at]) => [id, record.questions[id] ?? at] as const)
        retained.sort((a, b) => b[1] - a[1])
        const next = retained.slice(0, MAX_QUESTIONS)
        for (const [id] of next) this.noteSeen(record, id)
        if (next.length === Object.keys(record.questions).length && next.every(([id, at]) => record.questions[id] === at)) return false
        record.questions = Object.fromEntries(next)
        return true
      })
    } catch {
      if (isCurrent()) this.log('对话回退后待答记录校验失败') // i18n-ignore: 仅进日志
    } finally {
      if (isCurrent()) this.historyChecks.delete(key)
    }
  }

  private noteSeen({ agent, threadId }: Address, id: string): boolean {
    const key = JSON.stringify([agent, threadId, id])
    if (this.seen.has(key)) return false
    this.seen.add(key)
    if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value!)
    return true
  }

  private removeInteractions(agent: AgentKind, remove: (request: Interaction) => boolean): Set<string> {
    const threads = new Set<string>()
    for (const [id, request] of this.interactions[agent]) {
      if (!remove(request)) continue
      threads.add(request.threadId)
      this.interactions[agent].delete(id)
    }
    return threads
  }

  private update(agent: AgentKind, threadId: string, update: (record: AttentionRecord) => boolean): boolean {
    const key = keyOf(agent, threadId)
    const record = this.durable.get(key) ?? { agent, threadId, questions: {}, ...(this.archived.has(key) ? { archived: true as const } : {}) }
    if (!update(record)) return false
    if (recordTime(record)) this.durable.set(key, record)
    else this.durable.delete(key)
    if (this.durable.size > MAX_THREADS) {
      const oldest = [...this.durable].sort(([, a], [, b]) => recordTime(a) - recordTime(b))[0]!
      this.durable.delete(oldest[0])
      this.emit(oldest[1].agent, oldest[1].threadId)
    }
    this.save()
    this.emit(agent, threadId)
    return true
  }

  private entry(agent: AgentKind, threadId: string): ThreadAttentionEntry | null {
    const key = keyOf(agent, threadId)
    if (this.isArchived(key)) return null
    const record = this.durable.get(key)
    const accepted = this.accepted.get(key)
    const waiting = Object.entries(record?.questions ?? {}).flatMap(([id, at]) => accepted?.has(id) ? [] : [at])
    let at = Math.max(record?.failedAt ?? 0, ...waiting)
    let approvals = 0
    let questions = waiting.length
    for (const request of this.interactions[agent].values()) {
      if (request.threadId !== threadId) continue
      if (request.question) questions++
      else approvals++
      at = Math.max(at, request.at)
    }
    return at ? { agent, threadId, at, approvals, questions, failed: Boolean(record?.failedAt),
      ...(record?.failedAt !== undefined ? { failedAt: record.failedAt } : {}),
      ...(record?.interrupted ? { interrupted: true } : {}) } : null
  }

  private emit(agent: AgentKind, threadId: string): void {
    const dismissed = this.durable.get(keyOf(agent, threadId))?.dismissed
    this.publish({ agent, threadId, entry: this.entry(agent, threadId), ...(dismissed ? { dismissed: Object.keys(dismissed) } : {}) })
  }

  private save(): void {
    const tmp = `${this.file}.${process.pid}.tmp`
    try {
      fs.writeFileSync(tmp, `${JSON.stringify([...this.durable.values()])}\n`, { mode: 0o600 })
      fs.renameSync(tmp, this.file)
    } catch {
      this.log('待处理记录保存失败') // i18n-ignore: 仅进日志
    }
  }
}
