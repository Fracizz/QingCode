import { asRecord, finite, type Json } from '../agentV2'

/**
 * result.usage 只含本轮主代理，放在 total。modelUsage 与 total_cost_usd 是累计快照，不能跨轮相加。
 * last 是最近一次调用的计数（即当前上下文占用），由调用方从 assistant 消息里记下；缺省时退回累计值。
 */
export function tokenUsage(result: unknown, context: { last?: Json | null; window?: number | null } = {}): Json {
  const record = asRecord(result)
  const breakdown = tokenBreakdown(asRecord(record?.usage) ?? {})
  const cost = finite(record?.total_cost_usd)
  const estimatedCostUsd = cost !== null && cost >= 0 ? cost : undefined
  const cumulative = modelTotals(record?.modelUsage)
  return {
    total: breakdown,
    last: context.last ?? breakdown,
    // 没有可靠的最近一次调用计数时不给窗口：累计值跨多次调用，除以窗口会得出虚高的占用。
    modelContextWindow: context.last ? context.window ?? null : null,
    ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    ...(cumulative || estimatedCostUsd !== undefined ? {
      sessionUsage: { ...cumulative, ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}) },
    } : {}),
    estimated: true,
  }
}

/** 只带回合计。模型条目不完整时不能把部分模型的用量当成整个对话的用量。 */
function modelTotals(value: unknown) {
  const models = Object.values(asRecord(value) ?? {})
  if (!models.length) return
  let input = 0, output = 0, read = 0, write = 0, reasoning = 0
  for (const entry of models) {
    const model = asRecord(entry)
    const count = (key: string) => {
      const n = finite(model?.[key])
      return n !== null && Number.isSafeInteger(n) && n >= 0 ? n : null
    }
    const rawInput = count('inputTokens')
    const rawOutput = count('outputTokens')
    const cached = count('cacheReadInputTokens')
    const created = count('cacheCreationInputTokens')
    if (rawInput === null || rawOutput === null || cached === null || created === null) return
    input += rawInput + cached + created
    output += rawOutput
    read += cached
    write += created
    const thinking = count('thinkingTokens')
    if (thinking !== null && thinking <= rawOutput) reasoning += thinking
  }
  return { totalTokens: input + output, inputTokens: input, outputTokens: output,
    cachedInputTokens: read, cacheWriteInputTokens: write, reasoningOutputTokens: reasoning }
}

/** Anthropic usage 字段换成与 Codex 相同的 token 分项。 */
export function tokenBreakdown(usage: Record<string, unknown>) {
  const input = finite(usage.input_tokens) ?? 0
  const output = finite(usage.output_tokens) ?? 0
  const cached = finite(usage.cache_read_input_tokens) ?? 0
  const cacheWrite = finite(usage.cache_creation_input_tokens) ?? 0
  return {
    totalTokens: input + output + cached + cacheWrite,
    inputTokens: input + cached + cacheWrite,
    cachedInputTokens: cached,
    cacheWriteInputTokens: cacheWrite,
    outputTokens: output,
    reasoningOutputTokens: 0,
  }
}
