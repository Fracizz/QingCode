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

it.each([false, true])('领取单条消息也锁住自动发送，完成只删除选中的一条，迟到回执=%s', (late) => {
  const queue = new TerminalChatQueue()
  const first = { text: '第一条', images: [] }
  const third = { text: '第三条', images: [] }
  const rows = [first, items[0]!, third]
  const next = queue.change({ ...binding, version: queue.read(sessionId, 0).version, action: 'replace', items: rows }, 1)
  expect(next.itemDelivery).toBe(true)
  expect(() => parseQueue({ ...binding, version: next.version, action: 'claimItem', index: -1 })).toThrow()
  expect(() => queue.change({ ...binding, version: next.version, action: 'claimItem', index: 3 }, 2)).toThrow()
  const claim = queue.change(parseQueue({ ...binding, version: next.version, action: 'claimItem', index: 1 }), 2)
  expect(claim.claimed).toBe(1)
  expect(() => queue.change({ ...binding, version: claim.version, action: 'claim' }, 3)).toThrow()
  expect(() => queue.change({ ...binding, version: claim.version, action: 'replace', items: [first] }, 3)).toThrow()
  if (late) {
    const expired = queue.read(sessionId, 130_000)
    expect(expired).toMatchObject({ items: rows, unverified: true })
    expect(expired.claimed).toBeUndefined()
    queue.change({ ...binding, version: expired.version, action: 'replace', items: rows }, 130_001)
  }
  const result = queue.change({ ...binding, version: claim.version, action: 'complete' }, late ? 130_002 : 4)
  expect(result.items).toEqual([first, third])
  expect(result.claimed).toBeUndefined()
  expect(result.unverified).toBeUndefined()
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

it('单条发送回执丢失后，编辑和重排邻项仍要核对原条目', () => {
  const queue = new TerminalChatQueue()
  const suspect = { text: '可能已送达', images: [] }
  const initial = queue.change({ ...binding, version: queue.read(sessionId, 0).version, action: 'replace', items: [suspect, ...items] }, 1)
  const lease = queue.change({ ...binding, version: initial.version, action: 'claimItem', index: 0 }, 2)
  const expired = queue.read(sessionId, 130_000)
  const reordered = queue.change({ ...binding, version: expired.version, action: 'replace', items: [...items, suspect] }, 130_001)
  expect(reordered.unverified).toBe(true)
  expect(() => queue.change({ ...binding, version: reordered.version, action: 'claimItem', index: 1 }, 130_002)).toThrow()
  expect(() => queue.change({ ...binding, version: lease.version, action: 'complete' }, 130_003)).toThrow()
  const verified = queue.change({ ...binding, version: reordered.version, action: 'replace', items }, 130_004)
  expect(verified.unverified).toBeUndefined()
  expect(verified.items).toEqual(items)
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
  { text: ' /login', images: [] }, { text: '!echo', images: [] }, { text: '/clear', images: [] },
  { text: '/commit-push !echo', images: [] }, { text: '/commit-push\n/login', images: [] },
  { text: '/commit-push all', images: [resolve('queued.png')] },
  { text: '', images: [] }, { text: 'x', images: ['relative.png'] },
  { text: 'x', images: [resolve('file.txt')] }, { text: 'x', images: Array(51).fill(resolve('x.png')) },
])('共享队列拒绝命令、空消息和无效图片 %#', (item) => {
  expect(() => parseQueue({ ...binding, action: 'replace', version: sessionId, items: [item] })).toThrow()
})

it('共享队列接受以路径开头的正文', () => {
  const item = { text: '/server-mgmt/ccusage 新增重启', images: [] }
  expect(parseQueue({ ...binding, action: 'replace', version: sessionId, items: [item] })).toMatchObject({ items: [item] })
})

it('共享队列接受压缩命令，不接受附带图片', () => {
  const item = { text: '/compact', images: [] }
  const params = { ...binding, action: 'replace', version: sessionId }
  expect(new TerminalChatQueue().read(sessionId, 0).compactDelivery).toBe(true)
  expect(parseQueue({ ...params, items: [item] })).toMatchObject({ items: [item] })
  expect(() => parseQueue({ ...params, items: [{ ...item, images: [resolve('queued.png')] }] })).toThrow()
})

it('共享队列将单行技能存为独立条目', () => {
  const queue = new TerminalChatQueue()
  const { version, skillDelivery } = queue.read(sessionId, 0)
  expect(skillDelivery).toBe(true)
  const skill = { text: '/commit-push all 打包', images: [] }
  const next = queue.change(parseQueue({ ...binding, action: 'replace', version, items: [skill, ...items] }), 1)
  const claim = queue.change({ ...binding, action: 'claimItem', version: next.version, index: 0 }, 2)
  const done = queue.change({ ...binding, action: 'complete', version: claim.version }, 3)
  expect(done).toMatchObject({ skillDelivery: true, items })
})

it('摘要只报告当前会话的待发数量，绑定原轮才可代发，领取过期后不再可代发', () => {
  const queue = new TerminalChatQueue()
  const turn = '0d5f3c5e-7c3a-4a43-9d8e-0a3c2f1b9e01'
  expect(queue.summary(sessionId, 0)).toBeUndefined()
  const version = queue.read(sessionId, 0).version
  const paused = queue.change({ ...binding, action: 'replace', version, items }, 1)
  expect(queue.summary(sessionId, 1)).toEqual({ sessionId, items: 1, scheduled: false })
  expect(queue.summary('other', 1)).toBeUndefined()
  const scheduled = queue.change({ ...binding, action: 'replace', version: paused.version, items, turn }, 2, turn)
  expect(queue.summary(sessionId, 2)).toEqual({ sessionId, items: 1, scheduled: true })
  queue.change({ ...binding, action: 'claim', version: scheduled.version }, 3)
  expect(queue.summary(sessionId, 4)?.scheduled).toBe(true)
  expect(queue.summary(sessionId, 130_000)?.scheduled).toBe(false)
})
