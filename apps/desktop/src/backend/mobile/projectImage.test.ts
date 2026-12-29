import { expect, it, vi } from 'vitest'
import { mobileSandboxImage } from './projectAccess'
import { mobileThumbnail } from './imageThumbnail'

vi.mock('./imageThumbnail', () => ({ mobileThumbnail: vi.fn() }))

it('缩略图不改变原图下载，解码失败时不给预览请求回传大图', async () => {
  const content = 'A'.repeat(80 * 1024)
  const read = vi.fn(async () => ({ content, encoding: 'base64', truncated: false }))
  const params = { targetId: 'local', url: 'sandbox:/mnt/data/large.png' }
  vi.mocked(mobileThumbnail).mockResolvedValueOnce('data:image/jpeg;base64,AA==').mockResolvedValueOnce(null)
  expect(await mobileSandboxImage(read, { ...params, thumbnail: true })).toEqual({ thumbnail: 'data:image/jpeg;base64,AA==' })
  expect(await mobileSandboxImage(read, { ...params, thumbnail: true })).toEqual({ thumbnail: null })
  expect(await mobileSandboxImage(read, params)).toBe('data:image/png;base64,' + content)
  read.mockResolvedValueOnce({ content: 'AA==', encoding: 'base64', truncated: false })
  expect(await mobileSandboxImage(read, { ...params, thumbnail: true })).toBe('data:image/png;base64,AA==')
  expect(mobileThumbnail).toHaveBeenCalledTimes(2)
})
