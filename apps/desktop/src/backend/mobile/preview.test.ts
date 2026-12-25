import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { MobilePreviews } from './preview'
import { checkRpcWhitelist } from './gatewayPolicy'

const open = { action: 'open', projectId: 'project', targetId: 'node', address: 'http://localhost:5173/page?key=abc' }
const list = [{ id: 'project', targetId: 'node', path: '/demo' }]

it('网关校验设备、权限、项目、回环地址，拒绝越过预览入口直调隧道', async () => {
  let enabled = false
  const invoke = vi.fn(async (name: string) => name === 'projects.list' ? list : { id: 'test', port: 28000 })
  const preview = new MobilePreviews(invoke, () => enabled)
  expect(checkRpcWhitelist('server.req', { method: 'preview.open' }).ok).toBe(false)
  expect(checkRpcWhitelist('browserPreview.forward', open).ok).toBe(false)
  await expect(preview.run('phone', false, open)).rejects.toMatchObject({ code: 'terminal_disabled' })
  enabled = true
  await expect(preview.run('phone', false, { ...open, address: 'http://example.test' })).rejects.toMatchObject({ code: 'invalid_params' })
  expect(invoke).not.toHaveBeenCalled()
  await expect(preview.run('phone', false, { ...open, projectId: 'missing' })).rejects.toMatchObject({ code: 'not_found' })
  const { id } = await preview.run('phone', false, open) as { id: string }
  expect(invoke).toHaveBeenCalledWith('browserPreview.forward', { targetId: 'node', host: 'localhost', port: 5173 })
  await expect(preview.run('other', false, { action: 'close', id })).rejects.toMatchObject({ code: 'not_found' })
  await expect(preview.run('phone', true, { action: 'frame', id })).rejects.toMatchObject({ code: 'not_found' })
  preview.clear('phone')
  expect(invoke).toHaveBeenCalledWith('browserPreview.release', { id: 'test' })
  expect(preview.upgrade(id, new PassThrough())).toBe(false)
})

it('网页仅能读自己的画面，输入校验、超时和关闭会回收窗口与转发', async () => {
  vi.useFakeTimers()
  try {
    const view = vi.fn(async () => ({ image: 'test' }))
    const invoke = vi.fn(async (name: string) => name === 'projects.list' ? list : { id: 'forward', port: 28000 })
    const preview = new MobilePreviews(invoke, () => true, view)
    const { id } = await preview.run('web', true, open) as { id: string }
    expect(view).toHaveBeenCalledWith(id, expect.objectContaining({ action: 'open', url: 'http://127.0.0.1:28000/page?key=abc' }))
    expect(preview.upgrade(id, new PassThrough())).toBe(false)
    await expect(preview.run('web', true, { action: 'frame', id, input: { kind: 'tap', x: 8, y: 0 } })).rejects.toThrow()
    expect(await preview.run('web', true, { action: 'frame', id, input: { kind: 'tap', x: 0.2, y: 0 } })).toEqual({ image: 'test' })
    vi.advanceTimersByTime(91_000)
    expect(view).toHaveBeenCalledWith(id, { action: 'close' })
    expect(invoke).toHaveBeenCalledWith('browserPreview.release', { id: 'forward' })
  } finally {
    vi.useRealTimers()
  }
})
