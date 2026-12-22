import { expect, it, vi } from 'vitest'
import { completeHtmlRead, MAX_HTML_PREVIEW_BYTES } from './htmlRead'

const first = {
  content: '中', length: 3, size: 5, offset: 0, mtimeMs: 10,
  encoding: 'utf8' as const, truncated: true, binary: false,
}
const last = { ...first, content: 'ok', offset: 3, length: 2, truncated: false }
const current = () => true

it('按字节续读，完整拼接后再展示', async () => {
  const read = vi.fn(async () => last)
  expect(await completeHtmlRead(first, read, current)).toEqual({ ...first, content: '中ok', length: 5, truncated: false })
  expect(read).toHaveBeenCalledWith(3)
})

it('10 MiB 允许读完，超过上限、二进制或关闭预览不再请求', async () => {
  const size = 10 * 1024 * 1024
  expect(MAX_HTML_PREVIEW_BYTES).toBe(size)
  const read = vi.fn(async () => ({ ...last, size, length: size - 3 }))
  expect((await completeHtmlRead({ ...first, size }, read, current)).truncated).toBe(false)
  await completeHtmlRead({ ...first, size: size + 1 }, read, current)
  await completeHtmlRead({ ...first, binary: true }, read, current)
  await completeHtmlRead(first, read, () => false)
  expect(read).toHaveBeenCalledTimes(1)
})

it.each([{ size: 6 }, { mtimeMs: 11 }, { offset: 4 }, { length: 0 }, { truncated: true }, { binary: true }])(
  '拒绝拼接变化或不完整的分段 %j', async (change) => {
    await expect(completeHtmlRead(first, async () => ({ ...last, ...change }), current)).rejects.toThrow()
  })
