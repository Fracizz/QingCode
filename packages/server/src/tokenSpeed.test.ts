import { expect, it, vi } from 'vitest'
import { TokenMeter } from './tokenSpeed'
import { TurnTiming } from './turnTiming'

const piDelta = (output?: number) => ({
  type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'x', partial: { usage: { output } } },
})
const piEnd = (output: number) => ({
  type: 'message_end', message: { role: 'assistant', usage: { input: 80, cacheRead: 400, cacheWrite: 20, output } },
})

it('只用最近 15 秒的计数，首个样本之后每 5 秒最多刷新一次，最终用实际用量校准', () => {
  const publish = vi.fn()
  const meter = new TokenMeter(0, publish)
  for (let i = 1; i <= 22; i++) meter.pi(piDelta(i <= 7 ? i * 10 : (i - 7) * 20 + 70), i * 1000)
  expect(publish.mock.calls.map(([value]) => value.liveRate)).toEqual([10, 10, 160 / 11, 250 / 15, 20])
  meter.pi(piEnd(420), 25_000)
  expect(meter.snapshot()).toEqual({ firstMs: 1000, input: 500, cached: 400, generationMs: 21_000, output: 420, samples: 1 })
  meter.pi(piDelta(), 75_000)
  meter.pi(piDelta(), 76_000)
  meter.pi(piEnd(20), 76_200)
  expect(meter.snapshot()).toMatchObject({ generationMs: 22_000, output: 440, samples: 2 })
})

it('稀疏上报、等待审批和瞬间完成的片段都不产生虚高的速度', () => {
  const publish = vi.fn()
  const meter = new TokenMeter(0, publish)
  meter.pi(piDelta(5), 1000)
  meter.pi(piDelta(120), 20_000)
  meter.pause()
  meter.pi(piDelta(140), 50_000)
  meter.pi(piDelta(150), 50_031)
  meter.pi(piEnd(150), 51_000)
  expect(publish).not.toHaveBeenCalled()
  expect(meter.snapshot()).not.toHaveProperty('output')
})

it('Claude 同一消息多个块只结算一次，SDK 最终首 Token 时间优先，子代理隔离', () => {
  const meter = new TokenMeter(0, vi.fn())
  const stream = (event: object, at: number) => meter.claude({ type: 'stream_event', event }, at)
  stream({ type: 'message_start', message: { id: 'a', usage: { input_tokens: 42, cache_read_input_tokens: 100 } } }, 900)
  stream({ type: 'content_block_delta', delta: { thinking: 'a' } }, 1000)
  meter.claude({ type: 'assistant', message: { id: 'a', usage: { output_tokens: 7 } } }, 1100)
  stream({ type: 'content_block_delta', delta: { text: 'b' } }, 3000)
  meter.claude({ type: 'stream_event', parent_tool_use_id: 'x', event: { type: 'content_block_delta', delta: { text: 'x' } } }, 3100)
  stream({ type: 'message_delta', usage: { output_tokens: 100 } }, 3200)
  stream({ type: 'message_stop' }, 3300)
  meter.claude({ type: 'result', ttft_ms: 850, usage: { output_tokens: 900 } }, 4500)
  expect(meter.snapshot()).toEqual({ firstMs: 850, input: 142, cached: 100, output: 100, samples: 1, generationMs: 2000 })
})

it('Claude 没下发思考原文时扣除思考 token，缺少计数的片段舍弃，已下发原文的照常计入', () => {
  const run = (thinking: string, details?: number, between = false) => {
    const meter = new TokenMeter(0, vi.fn())
    const stream = (event: object, at: number) => meter.claude({ type: 'stream_event', event }, at)
    const delta = (at: number, value: object) => stream({ type: 'content_block_delta', delta: value }, at)
    stream({ type: 'message_start', message: { id: 'a', usage: { input_tokens: 10, cache_read_input_tokens: 0 } } }, 900)
    if (between) delta(1000, { text: 'a' })
    stream({ type: 'content_block_start', content_block: { type: 'thinking', thinking: '' } }, 1000)
    delta(1000, { type: 'thinking_delta', thinking })
    delta(7000, { type: 'signature_delta', signature: 'x' })
    // 思考块结束时的快照先报 0，不能当作没有思考。
    meter.claude({ type: 'assistant', message: { id: 'a', usage: { output_tokens: 5, output_tokens_details: { thinking_tokens: 0 } } } }, 7010)
    delta(7100, { text: 'b' })
    delta(9100, { text: 'c' })
    stream({ type: 'message_delta', usage: { output_tokens: 400, ...(details !== undefined && { output_tokens_details: { thinking_tokens: details } }) } }, 9110)
    stream({ type: 'message_stop' }, 9120)
    return meter.snapshot()
  }
  expect(run('', 300)).toMatchObject({ output: 100, generationMs: 2000 })
  expect(run('', 300, true)).toMatchObject({ output: 100, generationMs: 2000 })
  expect(run('')).not.toHaveProperty('output')
  expect(run('', 400)).not.toHaveProperty('output')
  expect(run('想', 300)).toMatchObject({ output: 400, generationMs: 8100 })
})

it('Codex 正文用原生计数，缺失时用不含推理的调用用量，工具间隔不计，历史与实时一致', () => {
  const publish = vi.fn()
  const timing = new TurnTiming('codex', publish)
  let at = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => at)
  try {
    const notify = (ms: number, method: string, params: object) => {
      at = ms
      return timing.notification({ method, params: { threadId: 't', turnId: 'r', ...params } })
    }
    const delta = (ms: number) => notify(ms, 'item/agentMessage/delta', { delta: 'x' })
    const usage = (ms: number, totalTokens: number) => notify(ms, 'thread/tokenUsage/updated', { tokenUsage: {
      total: { totalTokens }, last: { inputTokens: 1200, cachedInputTokens: 1000, outputTokens: 150, reasoningOutputTokens: 70 },
    } })
    notify(0, 'turn/started', { turn: { id: 'r' } })
    delta(2000)
    delta(4000)
    notify(4010, 'item/completed', { item: { type: 'agentMessage' }, contentTokenCount: 90 })
    usage(4020, 1350)
    notify(4100, 'item/started', { item: { type: 'commandExecution' } })
    delta(34_100)
    usage(34_150, 1350)
    delta(35_100)
    usage(35_200, 2700)
    const tokenSpeed = { firstMs: 2000, input: 1200, cached: 1000, output: 170, generationMs: 3000, samples: 2 }
    expect(publish).toHaveBeenLastCalledWith({ method: 'qingcode/tokenSpeed/updated', params: { threadId: 't', turnId: 'r', tokenSpeed } })
    expect(notify(35_300, 'turn/completed', { turn: { id: 'r' } })).toMatchObject({ params: { turn: { tokenSpeed } } })
    const page = { data: [{ id: 'r', durationMs: 35_300 }] }
    expect(timing.history(page, 't')).toMatchObject({ data: [{ tokenSpeed }] })
    expect(timing.history(page, 'other')).toEqual(page)
    timing.clear()
    expect(timing.history(page, 't')).toEqual(page)
  } finally {
    clock.mockRestore()
  }
})

it('pi 重读历史时按原用户消息匹配速度，历史序号复用或切换会话不会串轮', () => {
  const timing = new TurnTiming('pi', vi.fn())
  const items = [{ type: 'userMessage', id: 'unique' }]
  timing.notification({ method: 'turn/started', params: { threadId: 'a', turn: { id: 'live', items } } })
  const meter = timing.meter({ threadId: 'a', turnId: 'live' })!
  const now = performance.now()
  meter.pi(piDelta(), now + 1000)
  meter.pi(piDelta(), now + 3000)
  meter.pi(piEnd(120), now + 3100)
  timing.notification({ method: 'turn/completed', params: { threadId: 'a', turn: { id: 'live', durationMs: 3200 } } })
  const page = { data: [{ id: 'history-1', status: 'completed', items }] }
  expect(timing.history(page, 'a')).toMatchObject({ data: [{ tokenSpeed: { output: 120, generationMs: 2000 } }] })
  expect(timing.history(page, 'b')).toEqual(page)
  const other = { data: [{ id: 'history-1', status: 'completed', items: [{ type: 'userMessage', id: 'later' }] }] }
  expect(timing.history(other, 'a')).toEqual(other)
  timing.clear()
  expect(timing.history(page, 'a')).toEqual(page)
})

it('工具开始后迟到的用量只按之前的数据计时，跨审批的同一份计数不拼接', () => {
  const meter = new TokenMeter(0, vi.fn())
  meter.pi(piDelta(), 1000)
  meter.pi(piDelta(), 2000)
  meter.pause()
  meter.pi(piEnd(50), 9000)
  meter.pi(piDelta(), 10_000)
  meter.pause()
  meter.pi(piDelta(), 30_000)
  meter.pi(piDelta(), 31_000)
  meter.pi(piEnd(300), 35_000)
  expect(meter.snapshot()).toMatchObject({ output: 50, generationMs: 1000, samples: 1 })
})
