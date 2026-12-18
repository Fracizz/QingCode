import { describe, expect, it } from 'vitest'
import type { MobileAgentSettings } from './agents'
import type { Project } from './types'
import {
  canContinueInTerminal, closeTerminalLaunch, focusTerminal, launchTerminal, newConversationRoute, reportTerminalLaunchSending,
  terminalPastePath, terminalRelativePath, useTerminalLaunch,
} from './terminalLaunch'

describe('终端上传路径缩短', () => {
  it('在启动目录下改用相对路径，保留原分隔符', () => {
    expect(terminalRelativePath('/srv/app/.qingcode/terminal-paste/1/a.png', '/srv/app')).toBe('.qingcode/terminal-paste/1/a.png')
    expect(terminalRelativePath('D:/code/app/.qingcode/terminal-paste/1/a.png', 'd:\\code\\app\\')).toBe('.qingcode/terminal-paste/1/a.png')
    expect(terminalRelativePath('D:\\code\\app\\.qingcode\\x.png', 'D:/code/app')).toBe('.qingcode\\x.png')
  })

  it('不在启动目录下或缺少目录时原样返回', () => {
    expect(terminalRelativePath('/srv/app2/a.png', '/srv/app')).toBe('/srv/app2/a.png')
    expect(terminalRelativePath('/srv/App/a.png', '/srv/app')).toBe('/srv/App/a.png')
    expect(terminalRelativePath('/srv/app/a.png', undefined)).toBe('/srv/app/a.png')
  })
})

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
    expect(newConversationRoute(settings(), 'local', 'pi')).toBe('chat')
    expect(newConversationRoute(settings({ agentTerminals: undefined }), 'ssh1', 'codex')).toBe('chat')
    expect(newConversationRoute(null, 'ssh1', 'codex')).toBe('chat')
  })

  it('只在终端运行的 Claude：存量「对话」设置按终端处理，旧电脑或未开手机终端时不可新建', () => {
    expect(newConversationRoute(settings(), 'local', 'claude')).toBe('terminal')
    const chat = settings({ agents: { ssh1: { claude: { enabled: true, conversationMode: 'chat' } } } })
    expect(newConversationRoute(chat, 'ssh1', 'claude')).toBe('terminal')
    const sdk = settings({ terminalEnabled: false, agents: { ssh1: { claude: { enabled: true, terminalView: 'sdk' } } } })
    expect(newConversationRoute(sdk, 'ssh1', 'claude')).toBe('chat')
    expect(newConversationRoute(sdk, 'local', 'claude')).toBe('unavailable')
    expect(newConversationRoute(settings({ agentTerminals: undefined }), 'ssh1', 'claude')).toBe('unavailable')
    expect(newConversationRoute(null, 'ssh1', 'claude')).toBe('unavailable')
    expect(newConversationRoute(settings({ terminalEnabled: false }), 'ssh1', 'claude')).toBe('unavailable')
  })

  it('电脑未保存时按网关下发的默认入口，显式保存优先', () => {
    const defaults = { conversationDefaults: { codex: 'chat', claude: 'terminal', pi: 'chat' } } as const
    expect(newConversationRoute(settings(defaults), 'local', 'claude')).toBe('terminal')
    expect(newConversationRoute(settings(defaults), 'local', 'codex')).toBe('chat')
    const chat = settings({ ...defaults, agents: { ssh1: { pi: { enabled: true, conversationMode: 'chat' } } }, conversationDefaults: { ...defaults.conversationDefaults, pi: 'terminal' } })
    expect(newConversationRoute(chat, 'ssh1', 'pi')).toBe('chat')
    expect(newConversationRoute(chat, 'local', 'pi')).toBe('terminal')
  })

  it('电脑未开启手机终端时退回对话', () => {
    const pi = settings({ terminalEnabled: false, agents: { ssh1: { pi: { enabled: true, conversationMode: 'terminal' } } } })
    expect(newConversationRoute(pi, 'ssh1', 'pi')).toBe('fallback')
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

describe('离开终端页时的后台发送', () => {
  const project = { id: 'p1', targetId: 't1', name: 'app' } as Project

  it('发送未结束时转入后台，结束后卸载；空闲时直接关闭', () => {
    useTerminalLaunch.setState({ request: null, background: [] })
    focusTerminal('d1', project, 'term1')
    const page = useTerminalLaunch.getState().request!
    const token = { termId: 'term2', sessionId: 'session', kind: 'claude' as const }
    const other = { ...token, termId: 'term3', sessionId: 'other' }
    // 实际发送的是页内切换后的 term2。
    reportTerminalLaunchSending(page.id, token, true)
    closeTerminalLaunch()
    expect(useTerminalLaunch.getState()).toMatchObject({ request: null, background: [{ id: page.id, focus: 'term2' }] })
    focusTerminal('d2', project, 'term2')
    expect(useTerminalLaunch.getState().request?.id).not.toBe(page.id)
    focusTerminal('d1', { ...project, id: 'p2' }, 'term2')
    expect(useTerminalLaunch.getState().request?.id).not.toBe(page.id)
    launchTerminal('d1', project, { kind: 'claude', from: 'session', fork: true })
    expect(useTerminalLaunch.getState().request?.id).not.toBe(page.id)
    launchTerminal('d1', project, { kind: 'claude', from: 'session' })
    expect(useTerminalLaunch.getState().request?.id).toBe(page.id)
    launchTerminal('d1', project, { kind: 'claude', newChat: true })
    const next = useTerminalLaunch.getState().request!
    expect(next.id).not.toBe(page.id)
    reportTerminalLaunchSending(next.id, other, true)
    focusTerminal('d1', project, 'term2')
    expect(useTerminalLaunch.getState()).toMatchObject({ request: { id: page.id }, background: [{ id: next.id }] })
    reportTerminalLaunchSending(page.id, token, false)
    expect(useTerminalLaunch.getState().request?.id).toBe(page.id)
    closeTerminalLaunch()
    reportTerminalLaunchSending(next.id, other, false)
    expect(useTerminalLaunch.getState()).toMatchObject({ request: null, background: [] })
  })
})
