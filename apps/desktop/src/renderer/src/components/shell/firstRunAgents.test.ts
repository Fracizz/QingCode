import { describe, expect, it } from 'vitest'
import { firstRunAgentAuthUnknown, firstRunAgentNeedsLogin, firstRunAgentUsable, firstRunDefaultAgent } from './firstRunAgents'

describe('首次使用引导的 Agent 检查', () => {
  it('已安装且认证已确认才算可用，pi 安装即可用', () => {
    expect(firstRunAgentUsable('codex', undefined)).toBe(false)
    expect(firstRunAgentUsable('codex', { found: true })).toBe(false)
    expect(firstRunAgentUsable('codex', { found: true, auth: 'loggedIn' })).toBe(true)
    expect(firstRunAgentUsable('claude', { found: true, auth: 'apiKey' })).toBe(true)
    expect(firstRunAgentUsable('claude', { found: true, auth: 'required' })).toBe(false)
    expect(firstRunAgentUsable('claude', { found: true, auth: 'unknown' })).toBe(false)
    expect(firstRunAgentUsable('pi', { found: true })).toBe(true)
    expect(firstRunAgentUsable('pi', { found: false })).toBe(false)
  })

  it('只有认证明确缺失时才提示登录', () => {
    expect(firstRunAgentNeedsLogin('codex', { found: true, auth: 'required' })).toBe(true)
    expect(firstRunAgentNeedsLogin('codex', { found: true, auth: 'unknown' })).toBe(false)
    expect(firstRunAgentNeedsLogin('codex', { found: false, auth: 'required' })).toBe(false)
    expect(firstRunAgentNeedsLogin('pi', { found: true, auth: 'required' })).toBe(false)
  })

  it('已安装但登录状态不明时单独提示，不与未登录混淆', () => {
    expect(firstRunAgentAuthUnknown('codex', { found: true, auth: 'unknown' })).toBe(true)
    expect(firstRunAgentAuthUnknown('codex', { found: true })).toBe(true)
    expect(firstRunAgentAuthUnknown('codex', { found: true, auth: 'required' })).toBe(false)
    expect(firstRunAgentAuthUnknown('claude', { found: true, auth: 'loggedIn' })).toBe(false)
    expect(firstRunAgentAuthUnknown('claude', { found: false })).toBe(false)
    expect(firstRunAgentAuthUnknown('pi', { found: true })).toBe(false)
  })

  it('默认 Agent 保留仍可用的手动选择，否则取第一个可用的', () => {
    const checks = {
      codex: { found: false },
      claude: { found: true, auth: 'loggedIn' as const },
      pi: { found: true },
    }
    expect(firstRunDefaultAgent(['codex', 'claude', 'pi'], checks)).toBe('claude')
    expect(firstRunDefaultAgent(['codex', 'claude', 'pi'], checks, 'pi')).toBe('pi')
    expect(firstRunDefaultAgent(['codex', 'claude', 'pi'], checks, 'codex')).toBe('claude')
    expect(firstRunDefaultAgent(['codex'], checks)).toBeUndefined()
  })
})
