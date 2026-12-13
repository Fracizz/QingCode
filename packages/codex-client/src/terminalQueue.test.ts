import { describe, expect, it, vi } from 'vitest'
import type { TerminalQueueParams, TerminalQueueSnapshot } from '../../protocol/src/terminalChat'
import { ChatQueue, isQueueMessage, nextQueueBatch } from './terminalQueue'
import type { TerminalChatState } from './terminalChat'

const binding = { termId: 'term', sessionId: 'session' }
function pair() {
  let next = 1
  let snapshot: TerminalQueueSnapshot = { version: 'v1', items: [] }
  const queue = vi.fn(async (p: TerminalQueueParams) => {
    if (p.version !== snapshot.version) throw new Error('stale')
    const items = p.action === 'replace' ? p.items : p.action === 'complete' ? snapshot.items.slice(p.count ?? Infinity) : snapshot.items
    snapshot = { version: 'v' + ++next, items, busy: p.action === 'claim' }
    return snapshot
  })
  function client() {
    const state: Partial<TerminalChatState> = {}
    const delivered = vi.fn()
    const q = new ChatQueue({ queue, queueDelivered: delivered, read: vi.fn(), input: vi.fn() }, binding,
      (patch) => Object.assign(state, patch), () => true)
    const sync = () => q.observe(snapshot, q.version)
    sync()
    return { q, sync, state, delivered }
  }
  return { a: client(), b: client(), client, queue }
}

describe('终端聊天双端排队', () => {
  it('另一端修改后旧端无法领取，重连仅恢复暂停内容，重新确认后才可发送', async () => {
    const { a, b, client } = pair()
    expect(await a.q.add('原文', [], 'turn')).toBe(true)
    b.sync()
    expect(b.state.queuePaused).toBe(true)
    const version = await b.q.beginEdit(b.q.version)
    expect(await b.q.finishEdit([{ text: '新内容', images: [] }], version!, 'turn')).toBe(true)
    const send = vi.fn(async () => true)
    expect(await a.q.send(send, 'turn')).toBe(false)
    expect(send).not.toHaveBeenCalled()
    a.sync()
    expect(a.state).toMatchObject({ queuePaused: true, queued: ['新内容'] })
    const c = client()
    expect(c.q.turn).toBeUndefined()
    await c.q.send(send)
    expect(send).toHaveBeenCalledExactlyOnceWith('新内容', expect.anything())
    a.sync()
    expect(a.state.queued).toEqual([])
  })

  it('重新编辑保持原位置，图片按最终顺序统一编号，正文和图片一起确认', async () => {
    const { a } = pair()
    await a.q.add('第一张 [a.png]', ['/a.png'], 'turn')
    await a.q.add('第二张 [b.png]', ['/b.png'], 'turn')
    const version = await a.q.beginEdit(a.q.version)
    expect(a.q.turn).toBeUndefined()
    const items = a.state.queueItems!
    await a.q.finishEdit([{ ...items[0]!, text: '修改 [a.png]' }, items[1]!], version!, 'turn')
    expect(a.q.turn).toBe('turn')
    await a.q.replace([...a.state.queueItems!].reverse(), a.q.version)
    const send = vi.fn(async () => true)
    await a.q.send(send, 'turn')
    // 与主聊天一致，每条单独发送，正文和图片一起确认。
    expect(send).toHaveBeenCalledExactlyOnceWith('第二张 [b.png]\n\n附图编号（按本条消息中图片的先后顺序）：\n1. [b.png]',
      expect.objectContaining({ images: ['/b.png'], turn: 'turn' }))
    expect(a.delivered).toHaveBeenCalledExactlyOnceWith(['/b.png'])
    expect(a.state.queued).toEqual(['修改 [a.png]'])
  })

  it('编辑期间切换视图，取消也不会自动续发，过期编辑不能覆盖其他端的修改', async () => {
    const { a, b } = pair()
    await a.q.add('原文', [], 'turn')
    const version = await a.q.beginEdit(a.q.version)
    a.q.pause()
    await a.q.finishEdit(undefined, version!, 'turn')
    expect(a.q.turn).toBeUndefined()
    const another = await a.q.beginEdit(a.q.version)
    b.sync()
    await b.q.remove(0)
    a.sync()
    expect(await a.q.finishEdit([{ text: '旧草稿', images: [] }], another!, 'turn')).toBe(false)
    expect(a.state.queued).toEqual([])
  })

  it('领取期间被接管就释放原消息，回车前失败时释放后可重新确认', async () => {
    const { a } = pair()
    await a.q.add('abc', [], 'turn')
    const send = vi.fn(async () => true)
    const pending = a.q.send(send, 'turn')
    a.q.pause()
    expect(await pending).toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(await a.q.send(async () => false)).toBe(false)
    expect(a.state).toMatchObject({ queuePaused: true, queued: ['abc'], queueBusy: false })
    expect(a.state.queueUnverified).toBeFalsy()
    expect(await a.q.send(send)).toBe(true)
  })

  it('回车已写出但未确认时保持领取，增删都不能抢先，迟到回执完成领取后不再重发', async () => {
    const { a, b, queue } = pair()
    await a.q.add('A', [], 'turn')
    let late!: () => void
    expect(await a.q.send(async (_, options) => { options.onAttempt(); late = options.onLateConfirmation; return false })).toBe(false)
    expect(a.state).toMatchObject({ queued: ['A'], queueBusy: true, queueUnverified: true })
    b.sync()
    expect(await b.q.add('C', [], 'turn')).toBe(false)
    const again = vi.fn(async () => true)
    expect(await b.q.send(again)).toBe(false)
    expect(again).not.toHaveBeenCalled()
    late()
    await vi.waitFor(() => expect(a.state.queued).toEqual([]))
    expect(queue.mock.calls.map(([p]) => p.action)).toEqual(['replace', 'claim', 'complete'])
    expect(a.delivered).toHaveBeenCalledOnce()
    expect(a.state.queueUnverified).toBe(false)
  })

  it('领取过期后目标标记待核对，任何一端都不能直接重发，改动正文后才可发送', async () => {
    const { a, b } = pair()
    await a.q.add('A', [], 'turn')
    await a.q.send(async (_, options) => { options.onAttempt(); return false })
    const lapsed = { version: 'lapsed', items: [{ text: 'A', images: [] }], unverified: true as const }
    b.q.observe(lapsed, b.q.version)
    expect(b.state).toMatchObject({ queueUnverified: true, queuePaused: true, queueBusy: false })
    const again = vi.fn(async () => true)
    expect(await b.q.send(again)).toBe(false)
    expect(again).not.toHaveBeenCalled()
  })

  it('无共享队列的旧目标同样保留可能已送达的内容，改动后才可再发', async () => {
    const state: Partial<TerminalChatState> = {}
    const q = new ChatQueue({ read: vi.fn(), input: vi.fn() }, binding, (patch) => Object.assign(state, patch), () => true)
    await q.add('A', [], 'turn')
    await q.send(async (_, options) => { options.onAttempt(); return false })
    expect(state.queueUnverified).toBe(true)
    const again = vi.fn(async () => true)
    expect(await q.send(again)).toBe(false)
    await q.replace([{ text: 'A', images: [] }], q.version)
    expect(await q.send(again)).toBe(false)
    await q.replace([{ text: 'A2', images: [] }], q.version)
    expect(await q.send(again)).toBe(true)
    expect(again).toHaveBeenCalledOnce()
  })

  it('每条排队消息单独一轮，送达后剩余内容接到新一轮再发送', async () => {
    const { a, queue } = pair()
    expect(isQueueMessage('/agent-cli-x 更新')).toBe(true)
    expect(isQueueMessage('/agent-cli-x 更新', ['/a.png'])).toBe(false)
    expect(isQueueMessage('/model opus')).toBe(false)
    expect(isQueueMessage('!ls')).toBe(false)
    expect(nextQueueBatch([{ text: 'A', images: [] }, { text: 'B', images: [] }, { text: '/x', images: [] }])).toBe(1)
    expect(nextQueueBatch([])).toBe(0)
    await a.q.add('/agent-cli-x 更新', [], 'turn')
    await a.q.add('然后检查', [], 'turn')
    await a.q.add('并汇报', [], 'turn')
    const send = vi.fn(async () => true)
    expect(await a.q.send(send, 'turn')).toBe(true)
    expect(send).toHaveBeenLastCalledWith('/agent-cli-x 更新', expect.objectContaining({ skill: true }))
    expect(queue).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'complete', count: 1 }))
    expect(a.state.queued).toEqual(['然后检查', '并汇报'])
    a.q.adopt('turn', true)
    expect(a.q.turn).toBeUndefined()
    a.q.adopt('next', true)
    expect(a.q.turn).toBe('next')
    expect(a.state.queuePaused).toBe(false)
    expect(await a.q.send(send, 'next')).toBe(true)
    expect(send).toHaveBeenLastCalledWith('然后检查', expect.objectContaining({ skill: false }))
    expect(a.state.queued).toEqual(['并汇报'])
  })
})

describe('插入后其余排队接到新一轮', () => {
  it('插入移出该条后不显示暂停，新一轮开始即接续；过期未接上才暂停', async () => {
    const { a } = pair()
    await a.q.add('插入这条', [], 'turn')
    await a.q.add('其余', [], 'turn')
    expect(a.q.handoff()).toBe(true)
    expect(a.q.turn).toBeUndefined()
    expect(await a.q.removeItem({ text: '插入这条', images: [] })).toBe(true)
    expect(a.state).toMatchObject({ queued: ['其余'], queuePaused: false })
    a.q.adopt('turn', true)
    expect(a.q.turn).toBeUndefined()
    a.q.adopt('next', true)
    expect(a.q.turn).toBe('next')
    expect(a.state.queuePaused).toBe(false)

    vi.useFakeTimers()
    try {
      expect(a.q.handoff()).toBe(true)
      vi.advanceTimersByTime(61_000)
      a.q.adopt(undefined, false)
      expect(a.state.queuePaused).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('已暂停的队列不会因插入恢复', async () => {
    const { a } = pair()
    await a.q.add('待确认', [], 'turn')
    a.q.pause()
    expect(a.q.handoff()).toBe(false)
    expect(a.state.queuePaused).toBe(true)
  })
})
