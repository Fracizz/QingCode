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

it('Agent 查看过的图片按路径读取，范围限于项目和临时目录，只接受位图', async () => {
  const invoke = vi.fn(async (method: string, _params: unknown): Promise<unknown> => method === 'projects.list'
    ? [{ id: 'p', targetId: 'local', path: '/repo' }] : { content: 'AA==', encoding: 'base64', truncated: false })
  const read = (path: string) => mobileSandboxImage(invoke, { targetId: 'local', path, thumbnail: true })
  expect(await read('/repo/docs/a.png')).toBe('data:image/png;base64,AA==')
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'fs.project.preview',
    params: { root: '/repo', path: 'docs/a.png', encoding: 'base64', length: 5 * 1024 * 1024 } })
  await read('/home/u/a.png')
  // 项目外的路径只交给目标机的临时目录检查，由它拒绝其他位置。
  expect(invoke).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'fs.temp.imagePreview', params: { path: '/home/u/a.png' } })
  const calls = invoke.mock.calls.length
  for (const path of ['/repo/.env', '/repo/a.svg', '']) await expect(read(path)).rejects.toMatchObject({ code: 'forbidden' })
  expect(invoke).toHaveBeenCalledTimes(calls)
})
