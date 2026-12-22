import { expect, it, vi } from 'vitest'
import { createReplyMarkdownCache } from './replyMarkdownCache'

it('切换时合并长回复的在途解析，完成后再次打开复用，失败后仍能重试', async () => {
  const parse = vi.fn(async (text: string) => text === 'invalid' ? null : text + ' tree')
  const cache = createReplyMarkdownCache(parse)
  const first = cache.load('first')
  expect(cache.load('first')).toBe(first)
  await cache.load('second')
  expect(await first).toBe('first tree')
  expect(cache.get('first')).toBe('first tree')
  expect(await cache.load('first')).toBe('first tree')
  expect(parse).toHaveBeenCalledTimes(2)
  await cache.load('invalid')
  expect(cache.get('invalid')).toBeUndefined()
  await cache.load('invalid')
  expect(parse).toHaveBeenCalledTimes(4)
})

it('按最近访问淘汰解析树，限制总长度和条数，单条超大结果不挤掉已有记录', () => {
  const cache = createReplyMarkdownCache(async () => null)
  for (let i = 0; i < 256; i++) cache.save(String(i), 'tree')
  expect(cache.get('0')).toBe('tree')
  cache.save('256', 'tree')
  expect(cache.get('0')).toBe('tree')
  expect(cache.get('1')).toBeUndefined()
  const large = 'x'.repeat(500_000)
  for (let i = 0; i < 5; i++) cache.save('new-' + i, large)
  expect(cache.get('new-0')).toBeUndefined()
  cache.save('oversize', large + large)
  expect(cache.get('oversize')).toBeUndefined()
  expect(cache.get('new-1')).toBe(large)
})
