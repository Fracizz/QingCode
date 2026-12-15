import { describe, expect, it } from 'vitest'
import { MAX_MERGED_DELTA_BYTES, ReplayBuffer } from './replayBuffer'

const msg = (n: number): Record<string, unknown> => ({ method: 'tick', params: { n } })

const delta = (text: string, itemId = 'answer', extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ method: 'item/agentMessage/delta', params: { threadId: 'thread', turnId: 'turn', itemId, delta: text, ...extra } })
const replayed = (messages: { seq: number; msg: Record<string, unknown> }[]) =>
  messages.map(({ seq, msg }) => [seq, (msg.params as { delta?: string }).delta])

describe('回放合并流式增量', () => {
  it('同一条目的相邻增量合成一条并用末条序号，缓冲里的原消息不变', () => {
    const buffer = new ReplayBuffer()
    const first = delta('你')
    for (const entry of [first, delta('好'), delta('，'), msg(1), delta('世界')]) buffer.push(entry)
    expect(replayed(buffer.since(0).messages)).toEqual([[3, '你好，'], [4, undefined], [5, '世界']])
    expect(first).toEqual(delta('你'))
    expect(replayed(buffer.since(0).messages)).toEqual([[3, '你好，'], [4, undefined], [5, '世界']])
  })

  it('从合并段中间续传时不重复也不遗漏', () => {
    const buffer = new ReplayBuffer()
    for (const text of ['a', 'b', 'c', 'd']) buffer.push(delta(text))
    expect(replayed(buffer.since(2).messages)).toEqual([[4, 'cd']])
    expect(replayed(buffer.range(0, 3, Infinity).messages)).toEqual([[3, 'abc']])
    expect(buffer.since(4).messages).toEqual([])
  })

  it('不同条目、带额外字段或推理增量保持原样', () => {
    const buffer = new ReplayBuffer()
    const reasoning = { method: 'item/reasoning/summaryTextDelta', params: { itemId: 'r', delta: 'x' } }
    for (const entry of [delta('a'), delta('b', 'other'), delta('c', 'other', { index: 1 }), reasoning, reasoning]) buffer.push(entry)
    expect(buffer.since(0).messages).toHaveLength(5)
  })

  it('合并不超过单条上限和分页预算，逐页拼接等于原文', () => {
    const buffer = new ReplayBuffer()
    const chunk = '字'.repeat(1000)
    for (let n = 0; n < 300; n++) buffer.push(delta(chunk))
    const whole = buffer.since(0).messages
    expect(whole.length).toBeGreaterThan(1)
    for (const { msg } of whole) expect(Buffer.byteLength(JSON.stringify(msg))).toBeLessThanOrEqual(MAX_MERGED_DELTA_BYTES)
    let text = ''
    for (let from = 0, more = true; more;) {
      const page = buffer.range(from, buffer.lastSeq, 10_000)
      expect(page.bytes).toBeLessThanOrEqual(10_000)
      text += replayed(page.messages).map(([, part]) => part).join('')
      from = page.messages.at(-1)!.seq
      more = page.more
    }
    expect(text).toBe(chunk.repeat(300))
  })
})

describe('ReplayBuffer', () => {
  it('seq 从 1 递增，since 只回放区间内的消息', () => {
    const buffer = new ReplayBuffer()
    expect(buffer.lastSeq).toBe(0)
    for (let i = 1; i <= 5; i++) expect(buffer.push(msg(i)).seq).toBe(i)
    expect(buffer.since(0)).toEqual({
      messages: [1, 2, 3, 4, 5].map((n) => ({ seq: n, msg: msg(n) })),
      truncated: false,
    })
    expect(buffer.since(3).messages.map((m) => m.seq)).toEqual([4, 5])
    expect(buffer.since(5)).toEqual({ messages: [], truncated: false })
  })

  it('条数上限淘汰旧消息并标记 truncated', () => {
    const buffer = new ReplayBuffer({ maxEntries: 3 })
    for (let i = 1; i <= 5; i++) buffer.push(msg(i))
    expect(buffer.size).toBe(3)
    expect(buffer.since(2)).toEqual({
      messages: [3, 4, 5].map((n) => ({ seq: n, msg: msg(n) })),
      truncated: false,
    })
    expect(buffer.since(0).messages.map((m) => m.seq)).toEqual([3, 4, 5])
    expect(buffer.since(0).truncated).toBe(true)
    expect(buffer.lastSeq).toBe(5)
  })

  it('字节上限淘汰旧消息', () => {
    // 只够放一条：第二条进来时第一条被淘汰。
    const oneSize = JSON.stringify(msg(1)).length
    const buffer = new ReplayBuffer({ maxBytes: oneSize + 5 })
    buffer.push(msg(1))
    buffer.push(msg(2))
    expect(buffer.size).toBe(1)
    const replay = buffer.since(0)
    expect(replay.messages.map((m) => m.seq)).toEqual([2])
    expect(replay.truncated).toBe(true)
  })

  it('非法 sinceSeq 按 0 处理', () => {
    const buffer = new ReplayBuffer({ maxEntries: 1 })
    buffer.push(msg(1))
    expect(buffer.since(Number.NaN).messages.map((m) => m.seq)).toEqual([1])
  })

  it('回放按序号及页预算前进，压缩队列后仍正确标记缺口', () => {
    const buffer = new ReplayBuffer({ maxEntries: 5 })
    for (let n = 1; n <= 2048; n++) buffer.push(msg(n))
    const first = buffer.range(0, 2047, 1)
    expect(first.messages.map(({ seq }) => seq)).toEqual([2044])
    expect(first).toMatchObject({ more: true, truncated: true })
    const last = buffer.range(2044, 2047, 1024)
    expect(last.messages.map(({ seq }) => seq)).toEqual([2045, 2046, 2047])
    expect(last).toMatchObject({ more: false, truncated: false })
  })
})
