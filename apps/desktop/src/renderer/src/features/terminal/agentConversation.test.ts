import { describe, expect, it } from 'vitest'
import { defaultAppSettings, mergeAppSettings } from '../settings/settingsModel'
import { prefersTerminal, terminalAgentLaunch, terminalAgents, terminalResumeRequest, terminalSessionId } from './agentConversation'

describe('终端对话入口', () => {
  const settings = mergeAppSettings(defaultAppSettings(), {
    agents: { ssh1: { claude: { conversationMode: 'terminal', path: '/opt/claude', configDir: '/home/u/.claude-work' }, pi: { enabled: false } } },
  })

  it('默认对话方式按目标 × Agent 区分', () => {
    expect(prefersTerminal(settings, 'ssh1', 'claude')).toBe(true)
    // 未设置时 Claude 默认走终端，Codex 默认对话。
    expect(prefersTerminal(settings, 'local', 'claude')).toBe(true)
    expect(prefersTerminal(settings, 'ssh1', 'codex')).toBe(false)
    const chat = mergeAppSettings(settings, { agents: { local: { claude: { conversationMode: 'chat' } } } })
    expect(prefersTerminal(chat, 'local', 'claude')).toBe(false)
  })

  it('只列出已启用的 Agent', () => {
    expect(terminalAgents(settings, 'ssh1')).toEqual(['codex', 'claude'])
    // 探测确认未安装的 Agent 不出现在菜单里，状态未知时照常列出。
    expect(terminalAgents(settings, 'ssh1', { codex: { state: 'unavailable' }, claude: { state: 'unknown' } })).toEqual(['claude'])
  })

  it('term.open 只带设置里的路径与配置目录及续接参数', () => {
    expect(terminalAgentLaunch(settings, 'ssh1', { kind: 'claude', from: 'abc', fork: true })).toEqual({
      kind: 'claude', runtime: { claudePath: '/opt/claude', claudeConfigDir: '/home/u/.claude-work' }, from: 'abc', fork: true,
    })
    expect(terminalAgentLaunch(settings, 'local', { kind: 'codex' })).toEqual({ kind: 'codex' })
  })

  it('终端模式下直接续接原会话，对话里已打开或运行时改为分出', () => {
    expect(terminalResumeRequest('claude', 't1', { terminalMode: true, inChat: false })).toEqual({ kind: 'claude', from: 't1' })
    expect(terminalResumeRequest('claude', 't1', { terminalMode: true, inChat: true })).toEqual({ kind: 'claude', from: 't1', fork: true })
    expect(terminalResumeRequest('codex', 't2', { terminalMode: false, inChat: false })).toEqual({ kind: 'codex', from: 't2', fork: true })
  })
})

describe('终端会话对应的对话', () => {
  const threads = [
    { id: 'old', agent: 'codex' as const, updatedAt: 90 },
    { id: 'new', agent: 'codex' as const, updatedAt: 150 },
    { id: 'newer', agent: 'codex' as const, updatedAt: 120 },
    { id: 'claude', agent: 'claude' as const, updatedAt: 200 },
  ]

  it('Claude、pi 直接用启动时指定的会话 id', () => {
    expect(terminalSessionId({ kind: 'claude', sessionId: 'sid' }, 100, threads)).toBe('sid')
  })

  it('Codex 取终端启动后更新过的最新同类会话', () => {
    expect(terminalSessionId({ kind: 'codex' }, 100, threads)).toBe('new')
    expect(terminalSessionId({ kind: 'codex' }, 300, threads)).toBeNull()
  })
})
