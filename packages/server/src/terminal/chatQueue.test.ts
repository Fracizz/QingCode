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

it('客户端失联后解锁保留原文，迟到的清空无效，切换会话看不到旧内容', () => {
  const queue = new TerminalChatQueue()
  const next = queue.change({ ...binding, version: queue.read(sessionId, 0).version, action: 'replace', items }, 1)
  const claim = queue.change({ ...binding, action: 'claim', version: next.version }, 2)
  const recovered = queue.read(sessionId, 130_000)
  expect(recovered.items).toEqual(items)
  expect(recovered.busy).toBeFalsy()
  expect(() => queue.change({ ...binding, version: claim.version, action: 'complete' }, 130_001)).toThrow()
  expect(queue.read('new-session', 130_002).items).toEqual([])
})

it.each([
  { text: ' /login', images: [] }, { text: '!echo', images: [] },
  { text: '', images: [] }, { text: 'x', images: ['relative.png'] },
  { text: 'x', images: [resolve('file.txt')] }, { text: 'x', images: Array(51).fill(resolve('x.png')) },
])('共享队列拒绝命令、空消息和无效图片 %#', (item) => {
  expect(() => parseQueue({ ...binding, action: 'replace', version: sessionId, items: [item] })).toThrow()
})
