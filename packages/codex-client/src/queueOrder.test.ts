import { expect, it } from 'vitest'
import { moveQueuedMessage } from './queueOrder'

const pause = { message: '暂停', isQueuePause: (error: string) => error === '上一轮中断' }
const ids = (list: { id: string }[]) => list.map(({ id }) => id).join('')

it('按落点移动，原位和未知消息返回原数组', () => {
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  expect(ids(moveQueuedMessage(list, 'a', 'c', 'after', pause))).toBe('bca')
  expect(ids(moveQueuedMessage(list, 'c', 'a', 'before', pause))).toBe('cab')
  expect(moveQueuedMessage(list, 'a', 'b', 'before', pause)).toBe(list)
  expect(moveQueuedMessage(list, 'x', 'b', 'before', pause)).toBe(list)
  expect(moveQueuedMessage(list, 'a', 'x', 'before', pause)).toBe(list)
})

it('正在发送的队首保持原位', () => {
  const list = [{ id: 'a', sending: true }, { id: 'b' }, { id: 'c' }]
  expect(moveQueuedMessage(list, 'a', 'c', 'after', pause)).toBe(list)
  expect(moveQueuedMessage(list, 'c', 'a', 'before', pause)).toBe(list)
  expect(ids(moveQueuedMessage(list, 'c', 'b', 'before', pause))).toBe('acb')
})

it('换队首后保持暂停：队列级原因随队首转移，消息自身的错误留在原消息', () => {
  expect(moveQueuedMessage([{ id: 'a', error: '上一轮中断' }, { id: 'b' }], 'b', 'a', 'before', pause))
    .toEqual([{ id: 'b', error: '上一轮中断' }, { id: 'a', error: undefined }])
  expect(moveQueuedMessage([{ id: 'a', error: '发送失败' }, { id: 'b' }], 'b', 'a', 'before', pause))
    .toEqual([{ id: 'b', error: '暂停' }, { id: 'a', error: '发送失败' }])
})
