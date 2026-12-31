import { expect, it, vi } from 'vitest'
import { clearOpenCodeGoQuota, openCodeGoProvider, openCodeGoView, refreshOpenCodeGoQuota, requestOpenCodeGoQuota, watchOpenCodeGoQuota } from './openCodeGo'
import { CodexRpcError } from './rpc'

it('只匹配完整的 pi 提供方 ID，不根据模型名或前缀匹配', () => {
  for (const id of ['opencode', 'opencode-go', 'opencode-go-zen']) expect(openCodeGoProvider(id + '/hy4')).toBe(id)
  for (const model of ['other/opencode', 'opencode-test/hy4', 'opencode', null]) expect(openCodeGoProvider(model)).toBeUndefined()
})

it('旧桥降级，其他错误不透传原文', async () => {
  const request = vi.fn().mockRejectedValueOnce(new CodexRpcError('unsupported', -32601)).mockRejectedValueOnce(new Error('secret'))
  expect(await requestOpenCodeGoQuota({ request }, 'opencode-go')).toBeNull()
  expect(await requestOpenCodeGoQuota({ request }, 'opencode')).toEqual({ error: 'unavailable' })
})

it('接口已报限额时，向下取整的 99% 不代表还剩 1%', () => {
  const view = openCodeGoView({ windows: [{ period: 'weekly', usedPercent: 99, limited: true, resetsAt: null }] })
  expect(view?.rows?.[0]).toMatchObject({ label: '每周 · 已达上限', value: { usedPercent: 100 } })
})

it('详情关闭时可刷新，打开后复用新读数，手动刷新不受自动间隔限制', async () => {
  vi.useFakeTimers()
  const rpc = { request: vi.fn().mockResolvedValue({ windows: [] }) }
  const update = vi.fn()
  try {
    await refreshOpenCodeGoQuota(rpc, 'opencode-go', 30)
    const stop = watchOpenCodeGoQuota(rpc, 'opencode-go', 30, update)
    expect(update).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await refreshOpenCodeGoQuota(rpc, 'opencode-go', 30)
    expect(rpc.request).toHaveBeenCalledTimes(1)
    await refreshOpenCodeGoQuota(rpc, 'opencode-go', 5)
    expect(update).toHaveBeenCalledTimes(2)
    await refreshOpenCodeGoQuota(rpc, 'opencode-go', 0)
    expect(update).toHaveBeenCalledTimes(3)
    stop()
    await refreshOpenCodeGoQuota(rpc, 'opencode-go', 0)
    expect(update).toHaveBeenCalledTimes(3)
  } finally {
    vi.useRealTimers()
  }
})

it('ignores old provider replies after logout', async () => {
  const rpc = { request: vi.fn().mockResolvedValue({ windows: [] }) }
  const update = vi.fn()
  const stop = watchOpenCodeGoQuota(rpc, 'opencode-go', null, update)
  const pending = refreshOpenCodeGoQuota(rpc, 'opencode-go', 0)
  clearOpenCodeGoQuota(rpc, 'opencode-go')
  await pending
  expect(update).toHaveBeenCalledExactlyOnceWith(null)
  stop()
})
