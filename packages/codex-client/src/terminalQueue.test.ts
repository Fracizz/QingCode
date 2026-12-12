import { describe, expect, it, vi } from 'vitest'
import type { TerminalQueueParams, TerminalQueueSnapshot } from '../../protocol/src/terminalChat'
import { ChatQueue } from './terminalQueue'
import type { TerminalChatState } from './terminalChat'

const binding = { termId: 'term', sessionId: 'session' }
function pair() {
  let next = 1
  let snapshot: TerminalQueueSnapshot = { version: 'v1', items: [] }
  const queue = vi.fn(async (p: TerminalQueueParams) => {
    if (p.version !== snapshot.version) throw new Error('stale')
    const items = p.action === 'replace' ? p.items : p.action === 'complete' ? [] : snapshot.items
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

  it('领取期间被接管就释放原消息，未确认时保留且不补发，迟到回执仅清未改动版本', async () => {
    const { a } = pair()
    await a.q.add('abc', [], 'turn')
    const send = vi.fn(async () => true)
    const pending = a.q.send(send, 'turn')
    a.q.pause()
    expect(await pending).toBe(false)
    expect(send).not.toHaveBeenCalled()
    let late!: () => void
    await a.q.send(async (_, options) => { late = options.onLateConfirmation; return false })
    expect(a.state).toMatchObject({ queuePaused: true, queued: ['abc'] })
    await a.q.replace([{ text: '修改后', images: [] }], a.q.version)
    late()
    expect(a.state.queued).toEqual(['修改后'])
  })
})
