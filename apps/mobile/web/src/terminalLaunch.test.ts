import { describe, expect, it } from 'vitest'
import type { MobileAgentSettings } from './agents'
import { canContinueInTerminal, newConversationRoute, terminalPastePath } from './terminalLaunch'

const settings = (patch: Partial<MobileAgentSettings> = {}): MobileAgentSettings => ({
  defaultAgent: 'codex',
  defaultAgents: {},
  agents: { ssh1: { claude: { enabled: true, conversationMode: 'terminal' }, codex: { enabled: true } } },
  agentTerminals: true,
  terminalEnabled: true,
  ...patch,
} as MobileAgentSettings)

describe('新建对话入口', () => {
  it('按目标 × Agent 的默认方式分流，旧电脑一律走对话', () => {
    expect(newConversationRoute(settings(), 'ssh1', 'claude')).toBe('terminal')
    expect(newConversationRoute(settings(), 'ssh1', 'codex')).toBe('chat')
    expect(newConversationRoute(settings(), 'local', 'claude')).toBe('chat')
    expect(newConversationRoute(settings({ agentTerminals: undefined }), 'ssh1', 'claude')).toBe('chat')
    expect(newConversationRoute(null, 'ssh1', 'claude')).toBe('chat')
  })

  it('电脑未保存时按网关下发的默认入口，显式保存优先', () => {
    const defaults = { conversationDefaults: { codex: 'chat', claude: 'terminal', pi: 'chat' } } as const
    expect(newConversationRoute(settings(defaults), 'local', 'claude')).toBe('terminal')
    expect(newConversationRoute(settings(defaults), 'local', 'codex')).toBe('chat')
    const chat = settings({ ...defaults, agents: { ssh1: { claude: { enabled: true, conversationMode: 'chat' } } } })
    expect(newConversationRoute(chat, 'ssh1', 'claude')).toBe('chat')
  })

  it('电脑未开启手机终端时退回对话', () => {
    expect(newConversationRoute(settings({ terminalEnabled: false }), 'ssh1', 'claude')).toBe('fallback')
  })

  it('对话转终端需要网关支持且终端已开启', () => {
    expect(canContinueInTerminal(settings(), 'pi')).toBe(true)
    expect(canContinueInTerminal(settings({ terminalEnabled: false }), 'pi')).toBe(false)
    expect(canContinueInTerminal(settings({ agentTerminals: undefined }), 'claude')).toBe(false)
  })
})

describe('上传路径转义', () => {
  it('安全路径原样返回', () => {
    expect(terminalPastePath('/srv/app/.qingcode/terminal-paste/1/a.png', undefined)).toBe('/srv/app/.qingcode/terminal-paste/1/a.png')
  })

  it('POSIX 用反斜杠转义，Windows 整体加双引号', () => {
    expect(terminalPastePath('/srv/my app/a(1).png', 'pty')).toBe('/srv/my\\ app/a\\(1\\).png')
    expect(terminalPastePath('D:\\My Code\\a.png', 'conpty')).toBe('"D:\\My Code\\a.png"')
  })

  it('含控制字符时拒绝', () => {
    expect(terminalPastePath('/srv/a\nb', 'pty')).toBeNull()
  })
})
