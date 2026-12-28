import { expect, it, vi } from 'vitest'
import { openCodeGoProvider, openCodeGoView, requestOpenCodeGoQuota } from './openCodeGo'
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
