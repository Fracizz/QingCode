import { describe, expect, it } from 'vitest'
import { directAgentRequest } from './agentPolicy'

describe('Claude 额度读取的直连授权', () => {
  const method = 'qingcode/claude/quota/read'

  it.each(['cache', 'detail'])('允许 Claude 读取额度，只转发 %s 模式', (mode) => {
    const msg = { id: 1, method, params: { mode, claudeConfigDir: '/other' } }
    expect(directAgentRequest('claude', method, msg)).toEqual({ id: 1, method, params: { mode } })
    expect(directAgentRequest('codex', method, msg)).toBeNull()
    expect(directAgentRequest('pi', method, msg)).toBeNull()
  })

  it.each([undefined, {}, { mode: 'manual' }])('拒绝无效参数 %j', (params) => {
    expect(directAgentRequest('claude', method, { id: 1, method, params })).toBeNull()
  })
})

it('直连查询 OpenCode Go 只保留 pi 提供方 ID', () => {
  const method = 'qingcode/pi/quota/read'
  const msg = { id: 1, method, params: { provider: 'opencode-go', url: 'https://example.invalid', piPath: '/other' } }
  expect(directAgentRequest('pi', method, msg)).toEqual({ id: 1, method, params: { provider: 'opencode-go' } })
  expect(directAgentRequest('claude', method, msg)).toBeNull()
  expect(directAgentRequest('pi', method, { ...msg, params: { provider: 'other' } })).toBeNull()
})
