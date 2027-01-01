import { afterEach, expect, it, vi } from 'vitest'
import { clearSandboxImages, sandboxImageLoader } from './sandboxImages'
import type { Gateway } from './client'
import { MOCK_FP } from './mock'

const conn = { id: 'test', name: '测试', host: 'localhost', port: 443, fp: MOCK_FP, token: 'mock', desktopName: '测试', createdAt: 0 }
const url = 'sandbox:/mnt/data/a.png'
const full = 'data:image/png;base64,AA=='
const thumb = 'data:image/jpeg;base64,AA=='
afterEach(() => {
  clearSandboxImages()
  vi.useRealTimers()
})

it('并发缩略图合并，跨组件命中缓存，点开读取原图，隔离目标和设备', async () => {
  const rpc = vi.fn().mockResolvedValueOnce({ thumbnail: thumb }).mockResolvedValue(full)
  const gateway: Pick<Gateway, 'rpc'> = { rpc }
  const load = sandboxImageLoader(gateway, conn, 'local')
  expect(await Promise.all([load(url, true), load(url, true)])).toEqual([thumb, thumb])
  expect(await sandboxImageLoader(gateway, conn, 'local')(url, true)).toBe(thumb)
  expect(rpc).toHaveBeenCalledExactlyOnceWith(conn, 'mobile.image.preview', { targetId: 'local', url, thumbnail: true })
  expect(await load(url)).toBe(full)
  expect(await load(url, true)).toBe(full)
  expect(rpc).toHaveBeenCalledTimes(2)
  await sandboxImageLoader(gateway, conn, 'another')(url)
  await sandboxImageLoader(gateway, { ...conn, id: 'other' }, 'local')(url)
  expect(rpc).toHaveBeenCalledTimes(4)
})

it('失败可以重试，旧网关直接返回原图时只下载一次，过期后重读', async () => {
  vi.useFakeTimers()
  const rpc = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(full)
  const load = sandboxImageLoader({ rpc }, conn, 'local')
  await expect(load(url, true)).rejects.toThrow('offline')
  expect(await load(url, true)).toBe(full)
  expect(await load(url)).toBe(full)
  expect(rpc).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(300_001)
  await load(url)
  expect(rpc).toHaveBeenCalledTimes(3)
})

it('清空缓存时已在途的结果不能写回', async () => {
  const rpc = vi.fn().mockResolvedValue(full)
  const load = sandboxImageLoader({ rpc }, conn, 'local')
  const request = load(url)
  clearSandboxImages()
  await request
  await load(url)
  expect(rpc).toHaveBeenCalledTimes(2)
})

it('目标机路径与沙箱地址分别传参', async () => {
  const rpc = vi.fn().mockResolvedValue(full)
  await sandboxImageLoader({ rpc }, conn, 'local')('/repo/a.png', true)
  expect(rpc).toHaveBeenCalledExactlyOnceWith(conn, 'mobile.image.preview', { targetId: 'local', path: '/repo/a.png', thumbnail: true })
})
