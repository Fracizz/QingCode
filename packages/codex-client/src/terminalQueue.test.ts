import { describe, expect, it, vi } from 'vitest'
import type { TerminalQueueParams, TerminalQueueSnapshot } from '../../protocol/src/terminalChat'
import { ChatQueue } from './terminalQueue'
import type { TerminalChatState } from './terminalChat'

const binding = { termId: 'term', sessionId: 'session' }
function pair(itemDelivery?: true) {
  let next = 1
  let snapshot: TerminalQueueSnapshot = { version: 'v1', items: [], itemDelivery }
  let claimed: number | undefined
  const queue = vi.fn(async (p: TerminalQueueParams) => {
    const finishing = p.action === 'complete' || p.action === 'release'
    if (p.version !== snapshot.version || !!snapshot.busy !== finishing) throw new Error('stale or busy')
    const items = p.action === 'replace' ? p.items : p.action === 'complete'
      ? (claimed === undefined ? [] : snapshot.items.filter((_, i) => i !== claimed)) : snapshot.items
    claimed = p.action === 'claimItem' ? p.index : undefined
    snapshot = { version: 'v' + ++next, items, itemDelivery, busy: p.action === 'claim' || p.action === 'claimItem', claimed }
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
  it('插入选中的图文，迟到回执不删除邻近条目，期间另一端不能领取', async () => {
    const { a, b, queue } = pair(true)
    const text = '相同正文 [image.png]'
    await a.q.add(text, [], 'turn')
    await a.q.add(text, ['/test/image.png'], 'turn')
    b.sync()
    const submit = vi.fn()
    expect(b.q.sendItem(1, b.q.version, 'steer', submit)).toBe(false)
    expect(b.q.sendItem(1, 'stale', 'insert', submit)).toBe(false)
    expect(submit).not.toHaveBeenCalled()
    let late!: () => void
    const insert = vi.fn<Parameters<ChatQueue['send']>[0]>(async (_, options) => {
      options.onAttempt()
      late = options.onLateConfirmation
      return false
    })
    expect(await b.q.sendItem(1, b.q.version, 'insert', insert)).toBe(false)
    expect(insert).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('1. [image.png]'), expect.objectContaining({ images: ['/test/image.png'] }))
    a.sync()
    expect(await a.q.send(submit)).toBe(false)
    late()
    await vi.waitFor(() => expect(b.state.queueItems).toEqual([{ text, images: [] }]))
    expect(b.state).toMatchObject({ queuePaused: true, queueBusy: false, queueUnverified: false })
    expect(queue.mock.calls.map(([p]) => p.action)).toEqual(['replace', 'replace', 'claimItem', 'complete'])
  })

  it('自动发送期间各端隐藏正在投递的消息，失败恢复，待核对时仍显示', async () => {
    const { a, b } = pair(true)
    await a.q.add('第一条', [], 'turn')
    await a.q.add('第二条', [], 'turn')
    b.sync()
    let during: unknown
    let otherSide: unknown
    // 共享轮次的目标逐条领取队首。
    expect(await a.q.send(async () => {
      during = a.state.queued
      b.sync()
      otherSide = b.state.queued
      return true
    }, 'turn', 0)).toBe(true)
    expect(during).toEqual(['第二条'])
    expect(otherSide).toEqual(['第二条'])
    expect(a.state.queued).toEqual(['第二条'])
    expect(await a.q.send(async () => {
      during = a.state.queued
      return false
    }, undefined, 0)).toBe(false)
    expect(during).toEqual([])
    expect(a.state.queued).toEqual(['第二条'])
    expect(await a.q.send(async (_, options) => { options.onAttempt(); return false }, undefined, 0)).toBe(false)
    expect(a.state).toMatchObject({ queued: ['第二条'], queueUnverified: true })
    b.sync()
    expect(b.state.queued).toEqual([])
  })

  it('旧目标共享队列只有一条时可沿用原领取，多条时不领取整队', async () => {
    const { a, queue } = pair()
    await a.q.add('第一条', [], 'turn')
    await a.q.add('第二条', [], 'turn')
    const submit = vi.fn(async () => true)
    expect(a.q.sendItem(0, a.q.version, 'steer', submit)).toBe(false)
    expect(submit).not.toHaveBeenCalled()
    await a.q.remove(1)
    expect(await a.q.sendItem(0, a.q.version, 'steer', submit)).toBe(true)
    expect(queue.mock.calls.map(([p]) => p.action).slice(-2)).toEqual(['claim', 'complete'])
  })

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
    expect(send).toHaveBeenCalledWith('第二张 [b.png]\n\n修改 [a.png]\n\n附图编号（按本条消息中图片的先后顺序）：\n1. [b.png]\n2. [a.png]',
      expect.objectContaining({ images: ['/b.png', '/a.png'], turn: 'turn' }))
    expect(a.delivered).toHaveBeenCalledExactlyOnceWith(['/b.png', '/a.png'])
    expect(a.state.queued).toEqual([])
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
})
