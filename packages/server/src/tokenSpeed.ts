import type { TokenSpeed } from '@qn/protocol'
import { asRecord, type Json } from './agentV2'

const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined
const MIN_MS = 250
const REFRESH_MS = 5_000
const WINDOW_MS = 15_000

/** 每轮独立采样。只在有累计 token 计数时计算滑动速度，绝不把文本块数当 token 数。 */
export class TokenMeter {
  private firstMs?: number
  private input?: number
  private cached?: number
  private output = 0
  private generationMs = 0
  private samples = 0
  private firstRequest = true
  private start?: number
  private last = 0
  private paused = false
  private incomplete = false
  private points: { at: number; tokens: number }[] = []
  private lastRefresh = -Infinity
  private liveRate?: number
  private native = false
  private itemId?: string
  private ambiguous = false
  private lastTotal?: number
  private claudeUsage?: Json
  private claudeOutput?: number
  private claudeId?: string
  private claudeOpen = false
  private claudeThinking?: number
  /** none：没有思考块；hidden：有思考块但没下发原文；shown：思考原文已计入采样时间。 */
  private claudeThought: 'none' | 'hidden' | 'shown' = 'none'
  private claudeGap = false

  constructor(private readonly started: number, private readonly publish: (speed: TokenSpeed) => void) {}

  snapshot(): TokenSpeed | undefined {
    if (!this.samples && this.firstMs === undefined && !this.liveRate) return
    return {
      ...(this.firstMs !== undefined && { firstMs: this.firstMs }),
      ...(this.input !== undefined && { input: this.input, cached: this.cached }),
      ...(this.samples && { output: this.output, generationMs: this.generationMs, samples: this.samples }),
      ...(this.liveRate && { liveRate: this.liveRate }),
    }
  }

  private observeFirst(now: number) {
    if (this.firstRequest && this.firstMs === undefined) this.firstMs = Math.round(now - this.started)
  }

  private delta(now: number, tokens?: number) {
    this.observeFirst(now)
    // 同一份用量覆盖暂停前后两段时无法分摊，整段舍弃。只有末尾用量迟到仍可结算。
    if (this.paused) this.incomplete = true
    this.start ??= now
    this.last = now
    if (!tokens) return
    const previous = this.points.at(-1)
    if (previous && tokens < previous.tokens) {
      this.points = [{ at: now, tokens }]
      this.liveRate = undefined
      return
    }
    if (previous && tokens === previous.tokens) return
    // 每秒最多留一个端点。稀疏上报不跨过窗口外推。
    if (previous && now - previous.at < 1000) return
    this.points.push({ at: now, tokens })
    while (this.points[0]!.at < now - WINDOW_MS) this.points.shift()
    const first = this.points[0]!
    if (now - first.at < 1000 || now - this.lastRefresh < REFRESH_MS) return
    this.lastRefresh = now
    this.liveRate = (tokens - first.tokens) * 1000 / (now - first.at)
    this.publish(this.snapshot()!)
  }

  private recordInput(input: unknown, cached: unknown) {
    const total = count(input)
    const hit = count(cached)
    if (!this.firstRequest || total === undefined || hit === undefined || hit > total) return
    this.input = total
    this.cached = hit
  }

  private settle(tokens?: number) {
    const ms = this.start === undefined ? 0 : Math.round(this.last - this.start)
    const measured = !this.incomplete && !!tokens && ms >= MIN_MS
    if (measured) {
      this.output += tokens
      this.generationMs += ms
      this.samples++
    }
    this.start = undefined
    this.paused = false
    this.incomplete = false
    this.points = []
    const refresh = measured || this.liveRate !== undefined
    this.liveRate = undefined
    const speed = this.snapshot()
    if (refresh && speed) this.publish(speed)
  }

  /** Codex 的正文计数与调用用量有重叠，优先采用能精确配对的正文。 */
  codex(method: string, params: Json, now: number) {
    if ((method === 'item/reasoning/textDelta' || method === 'item/reasoning/summaryTextDelta') && params.delta) {
      this.observeFirst(now)
    } else if (method === 'item/agentMessage/delta' && params.delta) {
      const id = typeof params.itemId === 'string' ? params.itemId : undefined
      if (this.itemId && id !== this.itemId) {
        this.ambiguous = true
        this.settle()
      }
      this.itemId = id
      this.delta(now)
    } else if (method === 'item/completed' && asRecord(params.item)?.type === 'agentMessage') {
      const tokens = count(params.contentTokenCount)
      if (tokens && (!this.itemId || asRecord(params.item)?.id === this.itemId)) {
        this.native = true
        this.itemId = undefined
        this.settle(tokens)
      }
    } else if (method === 'thread/tokenUsage/updated') {
      const usage = asRecord(params.tokenUsage)
      const last = asRecord(usage?.last)
      const total = count(asRecord(usage?.total)?.totalTokens)
      if (!last || (total !== undefined && total === this.lastTotal)) return
      this.lastTotal = total
      this.recordInput(last.inputTokens, last.cachedInputTokens)
      const output = count(last.outputTokens)
      const reasoning = count(last.reasoningOutputTokens)
      this.settle(!this.native && !this.ambiguous && output && reasoning !== undefined && output > reasoning ? output - reasoning : undefined)
      this.native = false
      this.ambiguous = false
      this.itemId = undefined
      this.firstRequest = false
    }
  }

  /** 工具和等待审批切断采样，不能拿下一段的结束时间减去上一段的开始时间。 */
  pause() {
    if (this.firstMs === undefined) this.firstRequest = false
    if (this.start === undefined) return
    this.paused = true
    this.points = []
    if (this.liveRate !== undefined) {
      this.liveRate = undefined
      const speed = this.snapshot()
      if (speed) this.publish(speed)
    }
  }

  pi(event: Json, now: number) {
    const message = asRecord(event.message)
    if (event.type === 'message_update') {
      const update = asRecord(event.assistantMessageEvent)
      if (!update?.delta || !['text_delta', 'thinking_delta', 'toolcall_delta'].includes(String(update.type))) return
      const usage = asRecord(asRecord(update.partial)?.usage) ?? asRecord(message?.usage)
      this.delta(now, count(usage?.output))
    } else if (event.type === 'message_end' && message?.role === 'assistant') {
      const usage = asRecord(message.usage)
      const input = count(usage?.input)
      const hit = count(usage?.cacheRead)
      if (input !== undefined && hit !== undefined) this.recordInput(input + hit + (count(usage?.cacheWrite) ?? 0), hit)
      this.settle(message.stopReason === 'aborted' || message.stopReason === 'error' ? undefined : count(usage?.output))
      this.firstRequest = false
    }
  }

  claude(message: Json, now: number) {
    if (message.parent_tool_use_id) return
    const event = message.type === 'stream_event' ? asRecord(message.event) : null
    if (event?.type === 'message_start') {
      this.finishClaude()
      const start = asRecord(event.message)
      this.claudeId = typeof start?.id === 'string' ? start.id : undefined
      this.claudeOpen = true
      this.claudeUsage = asRecord(start?.usage) ?? undefined
    } else if (event?.type === 'content_block_start') {
      const type = asRecord(event.content_block)?.type
      if ((type === 'thinking' || type === 'redacted_thinking') && this.claudeThought !== 'shown') {
        this.claudeThought = 'hidden'
        this.claudeGap = true
      }
    } else if (event?.type === 'content_block_delta') {
      const delta = asRecord(event.delta)
      if (delta?.thinking) this.claudeThought = 'shown'
      // 两段正文之间夹着未下发的思考时，去掉这段空档，与扣除的 token 对应。
      else if (this.claudeGap && this.start !== undefined && (delta?.text || delta?.partial_json)) this.start += now - this.last
      if (delta?.text || delta?.thinking || delta?.partial_json) this.claudeGap = false
      if (delta?.text || delta?.thinking || delta?.partial_json) {
        this.claudeOpen = true
        this.delta(now, count(asRecord(event.usage)?.output_tokens))
      }
    } else if (event?.type === 'message_delta') {
      const usage = asRecord(event.usage)
      this.claudeUsage = { ...this.claudeUsage, ...usage }
      this.claudeOutput = count(usage?.output_tokens) ?? this.claudeOutput
      this.claudeThinking = count(asRecord(usage?.output_tokens_details)?.thinking_tokens) ?? this.claudeThinking
    } else if (message.type === 'assistant' && this.claudeOpen) {
      const assistant = asRecord(message.message)
      if (!this.claudeId || assistant?.id === this.claudeId) {
        const usage = asRecord(assistant?.usage)
        this.claudeUsage = { ...this.claudeUsage, ...usage }
        this.claudeOutput = Math.max(this.claudeOutput ?? 0, count(usage?.output_tokens) ?? 0)
        // 中途快照可能先报 0，只采信正数。
        const thinking = count(asRecord(usage?.output_tokens_details)?.thinking_tokens)
        if (thinking) this.claudeThinking = Math.max(this.claudeThinking ?? 0, thinking)
      }
    } else if (event?.type === 'message_stop' || message.type === 'result' || message.type === 'user') {
      this.finishClaude()
      const ttft = count(message.ttft_ms)
      if (message.type === 'result' && ttft && ttft <= now - this.started) this.firstMs = ttft
    }
  }

  /** 思考没下发原文时，采样时间不含思考，token 也要扣除。没有思考计数就舍弃这一段，不给出虚高的速度。 */
  private claudeVisibleOutput() {
    if (this.claudeOutput === undefined || this.claudeThought === 'shown') return this.claudeOutput
    if (this.claudeThinking === undefined) return this.claudeThought === 'hidden' ? undefined : this.claudeOutput
    return Math.max(0, this.claudeOutput - this.claudeThinking)
  }

  private finishClaude() {
    if (!this.claudeOpen) return
    const usage = this.claudeUsage
    const input = count(usage?.input_tokens)
    const hit = count(usage?.cache_read_input_tokens)
    if (input !== undefined && hit !== undefined) this.recordInput(input + hit + (count(usage?.cache_creation_input_tokens) ?? 0), hit)
    this.settle(this.claudeVisibleOutput())
    this.claudeOutput = undefined
    this.claudeThinking = undefined
    this.claudeThought = 'none'
    this.claudeGap = false
    this.firstRequest = false
    this.claudeOpen = false
    this.claudeUsage = undefined
  }
}
