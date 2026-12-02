import { PROMPT_SUGGESTION_METHOD } from '@qn/protocol'
import { isRecord } from './agentV2'

const MAX_CACHED_SUGGESTIONS = 256
const MAX_SUGGESTION_LENGTH = 240
const PROMPT = 'Predict one short, specific next message the user might send, in the same language as their last message. '
  + 'Do not answer or execute it. Return only JSON of the form {"suggestion":"message"}, or {"suggestion":null} if there is no clear follow-up.'

type Candidate = {
  turnId?: string
  earlyCompletion?: { id: string; status: unknown }
  sample?: AbortController
}

function suggestionText(response: unknown, turnId: string): string | undefined {
  if (!isRecord(response) || response.sourceTurnId !== turnId || typeof response.text !== 'string' || response.text.length > 2_048) return
  try {
    const parsed: unknown = JSON.parse(response.text)
    if (!isRecord(parsed) || typeof parsed.suggestion !== 'string') return
    const text = parsed.suggestion.trim()
    // 建议直接填入可编辑的纯文本草稿，过滤不适合展示的输出。
    if (text && text.length <= MAX_SUGGESTION_LENGTH && !/[\x00-\x1f\x7f-\x9f]/.test(text)) return text
  } catch {
    // 提供方没返回预期结构时仅省略建议。
  }
}

/** 采样与原轮次按目标会话和轮次 ID 关联，迟到的结果不能进入新的草稿。 */
export class CodexPromptSuggestions {
  private readonly candidates = new Map<string, Candidate>()
  private readonly cache = new Map<string, { turnId: string; text: string }>()

  constructor(
    private readonly request: (params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>,
    private readonly notify: (message: Record<string, unknown>) => void,
  ) {}

  begin(threadId: string, enabled: boolean): Candidate | undefined {
    this.invalidate(threadId)
    if (!enabled) return
    const candidate: Candidate = {}
    this.candidates.set(threadId, candidate)
    return candidate
  }

  acknowledge(threadId: string, candidate: Candidate, turn: Record<string, unknown> | null): void {
    if (this.candidates.get(threadId) !== candidate) return
    if (typeof turn?.id !== 'string' || (turn.status !== 'inProgress' && turn.status !== 'completed')) {
      this.invalidate(threadId)
      return
    }
    candidate.turnId = turn.id
    const early = candidate.earlyCompletion
    if (early?.id === turn.id) this.completed(threadId, turn.id, early.status)
    else if (turn.status === 'completed') this.completed(threadId, turn.id, turn.status)
  }

  started(threadId: string, turnId: string): void {
    this.cache.delete(threadId)
    const candidate = this.candidates.get(threadId)
    if (candidate?.turnId && candidate.turnId !== turnId) this.invalidate(threadId)
  }

  completed(threadId: string, turnId: string, status: unknown): void {
    const candidate = this.candidates.get(threadId)
    if (!candidate) return
    if (!candidate.turnId) {
      candidate.earlyCompletion = { id: turnId, status }
      return
    }
    if (candidate.turnId !== turnId || candidate.sample) return
    if (status !== 'completed') {
      this.invalidate(threadId)
      return
    }
    const sample = new AbortController()
    candidate.sample = sample
    void this.request({
      threadId, expectedTurnId: turnId, prompt: PROMPT, effort: 'low', disableMcp: true, interruptOnCancel: true,
    }, sample.signal).then((response) => {
      if (this.candidates.get(threadId) !== candidate) return
      const text = suggestionText(response, turnId)
      if (!text) return
      this.cache.set(threadId, { turnId, text })
      if (this.cache.size > MAX_CACHED_SUGGESTIONS) this.cache.delete(this.cache.keys().next().value!)
      this.notify({ method: PROMPT_SUGGESTION_METHOD, params: { threadId, turnId, suggestion: text } })
    }).catch(() => {
      // 建议失败不影响原轮次，旧版本、限额和超时均无自动重试。
    }).finally(() => {
      if (this.candidates.get(threadId) === candidate) this.candidates.delete(threadId)
    })
  }

  invalidate(threadId: string): void {
    const candidate = this.candidates.get(threadId)
    this.candidates.delete(threadId)
    this.cache.delete(threadId)
    candidate?.sample?.abort()
  }

  clear(): void {
    for (const threadId of this.candidates.keys()) this.invalidate(threadId)
    this.cache.clear()
  }

  history(result: unknown, pageThreadId?: string): unknown {
    if (!this.cache.size || !isRecord(result)) return result
    const addSuggestion = (turns: unknown[], threadId: string) => {
      const cached = this.cache.get(threadId)
      return cached ? turns.map((turn) =>
        isRecord(turn) && turn.id === cached.turnId && turn.status === 'completed'
          ? { ...turn, promptSuggestion: cached.text } : turn,
      ) : turns
    }
    if (pageThreadId && Array.isArray(result.data)) return { ...result, data: addSuggestion(result.data, pageThreadId) }
    const thread = result.thread
    if (!isRecord(thread) || typeof thread.id !== 'string' || !Array.isArray(thread.turns) || !this.cache.has(thread.id)) return result
    return { ...result, thread: { ...thread, turns: addSuggestion(thread.turns, thread.id) } }
  }
}
