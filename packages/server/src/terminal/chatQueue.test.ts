import { expect, it } from 'vitest'
import { resolve } from 'node:path'
import { parseQueue, TerminalChatQueue } from './chatQueue'

const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
const binding = { sessionId, termId: 'term-1' }
const items = [{ text: '第二条', images: [resolve('queued.png')] }]

it('电脑和手机同时操作原队列，只有一个版本可领取，发送中不可改写或再次领取', () => {
  const queue = new TerminalChatQueue()
  const version = queue.read(sessionId, 0).version
  const params = parseQueue({ ...binding, action: 'replace', version, items })
  const next = queue.change(params, 0)
  expect(next.items).toEqual(items)
  expect(() => queue.change(params, 1)).toThrow()
  const claim = { ...binding, action: 'claim', version: next.version } as const
  const sending = queue.change(claim, 2)
  expect(sending.busy).toBe(true)
  expect(() => queue.change(claim, 3)).toThrow()
  expect(() => queue.change({ ...params, version: sending.version }, 4)).toThrow()
  expect(queue.change({ ...binding, action: 'complete', version: sending.version }, 5).items).toEqual([])
})

it('客户端失联后解锁保留原文并标记待核对，不能直接再领取，切换会话看不到旧内容', () => {
  const queue = new TerminalChatQueue()
  const next = queue.change({ ...binding, version: queue.read(sessionId, 0).version, action: 'replace', items }, 1)
  queue.change({ ...binding, action: 'claim', version: next.version }, 2)
  const recovered = queue.read(sessionId, 130_000)
  expect(recovered).toMatchObject({ items, unverified: true })
  expect(recovered.busy).toBeFalsy()
  expect(() => queue.change({ ...binding, version: recovered.version, action: 'claim' }, 130_001)).toThrow()
  // 打开编辑后原样保存仍待核对，改动正文才算用户已处理。
  const kept = queue.change({ ...binding, version: recovered.version, action: 'replace', items }, 130_002)
  expect(kept.unverified).toBe(true)
  const edited = queue.change({ ...binding, version: kept.version, action: 'replace', items: [{ text: '改过', images: [] }] }, 130_003)
  expect(edited.unverified).toBeUndefined()
  expect(queue.change({ ...binding, version: edited.version, action: 'claim' }, 130_004).busy).toBe(true)
  expect(queue.read('new-session', 130_005).items).toEqual([])
})

it('领取过期后原领取方迟到的完成回执只清除未被改动的内容', () => {
  const queue = new TerminalChatQueue()
  const next = queue.change({ ...binding, version: queue.read(sessionId, 0).version, action: 'replace', items }, 1)
  const claim = queue.change({ ...binding, action: 'claim', version: next.version }, 2)
  const recovered = queue.read(sessionId, 130_000)
  const done = queue.change({ ...binding, version: claim.version, action: 'complete' }, 130_001)
  expect(done.items).toEqual([])
  expect(done.unverified).toBeUndefined()
  expect(() => queue.change({ ...binding, version: claim.version, action: 'complete' }, 130_002)).toThrow()

  const other = new TerminalChatQueue()
  const queued = other.change({ ...binding, version: other.read(sessionId, 0).version, action: 'replace', items }, 1)
  const lease = other.change({ ...binding, action: 'claim', version: queued.version }, 2)
  const lapsed = other.read(sessionId, 130_000)
  other.change({ ...binding, version: lapsed.version, action: 'replace', items: [] }, 130_001)
  expect(() => other.change({ ...binding, version: lease.version, action: 'complete' }, 130_002)).toThrow()
  expect(recovered.version).not.toBe(claim.version)
})

it.each([
  { text: ' /login', images: [] }, { text: '!echo', images: [] },
  { text: '', images: [] }, { text: 'x', images: ['relative.png'] },
  { text: 'x', images: [resolve('file.txt')] }, { text: 'x', images: Array(51).fill(resolve('x.png')) },
])('共享队列拒绝命令、空消息和无效图片 %#', (item) => {
  expect(() => parseQueue({ ...binding, action: 'replace', version: sessionId, items: [item] })).toThrow()
})

it('技能调用可单独排队，送达前几条后其余保留', () => {
  expect(() => parseQueue({ ...binding, action: 'replace', version: sessionId,
    items: [{ text: '/agent-cli-x 更新', images: [resolve('x.png')] }] })).toThrow()
  expect(() => parseQueue({ ...binding, action: 'complete', version: sessionId, count: 0 })).toThrow()
  const queue = new TerminalChatQueue()
  const rows = [{ text: '/agent-cli-x 更新关联服务器', images: [] }, { text: '再检查', images: [] }]
  const next = queue.change(parseQueue({ ...binding, action: 'replace', version: queue.read(sessionId, 0).version, items: rows }), 0)
  const claim = queue.change(parseQueue({ ...binding, action: 'claim', version: next.version }), 1)
  const done = queue.change(parseQueue({ ...binding, action: 'complete', version: claim.version, count: 1 }), 2)
  expect(done).toMatchObject({ items: [rows[1]] })
  expect(done.busy).toBeUndefined()
})
