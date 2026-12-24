import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TermInfo } from '@qn/protocol'
import { useCodex } from '../../store/codex'
import { threadListKey } from '../../store/codexState'
import { configuredAgentOpen } from '../../../../shared/agentOpenConfig'
import { defaultAppSettings, mergeAppSettings } from '../settings/settingsModel'
import { continueTerminalInChat, focusAgentConversation, openAgentTerminal, openThreadInTerminal, prefersTerminal, startConversation, terminalAgentLaunch, terminalAgents, terminalResumeRequest, threadOpensInTerminal } from './agentConversation'
import { agentTerminalEntries, useAgentTerminals } from './agentTerminals'
import { useSettings } from '../settings/settingsStore'
import { pendingScope, threadTerminalScope, useTerminalDock } from './dockState'

describe('终端对话入口', () => {
  const settings = mergeAppSettings(defaultAppSettings(), {
    agents: { ssh1: { claude: { terminalView: 'chat', path: '/opt/claude', configDir: '/home/u/.claude-work' }, pi: { enabled: false } } },
  })

  it('Claude 未设置时默认使用 SDK，选过终端或终端聊天的目标保持原选择', () => {
    for (const terminalView of ['sdk', 'chat', 'terminal'] as const) {
      const current = mergeAppSettings(settings, { agents: { ssh1: { claude: { terminalView } } } })
      const prefs = current.agents.ssh1!.claude!
      expect(prefersTerminal(current, 'ssh1', 'claude')).toBe(terminalView !== 'sdk')
      expect(threadOpensInTerminal('claude', prefs)).toBe(terminalView !== 'sdk')
      expect(configuredAgentOpen('claude', prefs).claudeSdk).toBe(terminalView === 'sdk' ? true : undefined)
      expect(prefersTerminal(current, 'local', 'claude')).toBe(false)
      expect(terminalAgentLaunch(current, 'ssh1', { kind: 'claude' }).runtime).not.toHaveProperty('claudeSdk')
    }
  })

  it('默认对话方式按目标 × Agent 区分', () => {
    expect(prefersTerminal(settings, 'ssh1', 'claude')).toBe(true)
    // 未设置时 Claude 和 Codex 都默认对话。
    expect(prefersTerminal(settings, 'local', 'claude')).toBe(false)
    expect(prefersTerminal(settings, 'ssh1', 'codex')).toBe(false)
    const chat = mergeAppSettings(settings, { agents: { local: { claude: { conversationMode: 'terminal' }, pi: { conversationMode: 'terminal' } } } })
    // Claude 只看三选一设置，旧的对话方式不影响。
    expect(prefersTerminal(chat, 'local', 'claude')).toBe(false)
    expect(prefersTerminal(chat, 'local', 'pi')).toBe(true)
    expect(prefersTerminal(chat, 'local', 'codex')).toBe(false)
  })

  it('Claude 只有选择终端或终端聊天时才在终端打开会话', () => {
    expect(threadOpensInTerminal('claude')).toBe(false)
    expect(threadOpensInTerminal('claude', { terminalView: 'chat' })).toBe(true)
    expect(threadOpensInTerminal('claude', { terminalView: 'terminal' })).toBe(true)
    expect(threadOpensInTerminal('codex')).toBe(false)
    expect(threadOpensInTerminal('pi')).toBe(false)
  })

  it('新建 Claude 对话不带旧会话，显式分支才传来源和新名称', () => {
    const previous = useSettings.getState().settings
    useSettings.setState({ settings: mergeAppSettings(settings, { agents: { local: { claude: { terminalView: 'chat' } } } }) })
    const openNew = vi.spyOn(useTerminalDock.getState(), 'openNew').mockImplementation(() => {})
    try {
      const project = { targetId: 'local', cwd: '/selected' }
      expect(startConversation({ ...project, agent: 'claude' })).toBe('terminal')
      expect(openNew).toHaveBeenNthCalledWith(1, { ...project, agent: { kind: 'claude', newChat: true } })
      openAgentTerminal(project.targetId, project.cwd, { kind: 'claude', from: 'source', fork: true }, '需求评审')
      expect(openNew).toHaveBeenNthCalledWith(2, {
        ...project, agent: { kind: 'claude', from: 'source', fork: true, forkName: '需求评审（分支）' },
      })
    } finally {
      useSettings.setState({ settings: previous })
      openNew.mockRestore()
    }
  })

  it('终端聊天模式下仅「新对话」标记创建来源', () => {
    const previous = useSettings.getState().settings
    const current = mergeAppSettings(settings, { agents: { ssh1: { claude: { terminalView: 'chat' } } } })
    const openNew = vi.spyOn(useTerminalDock.getState(), 'openNew').mockImplementation(() => {})
    try {
      useSettings.setState({ settings: current })
      startConversation({ targetId: 'ssh1', cwd: '/project', agent: 'claude' })
      expect(terminalAgentLaunch(current, 'ssh1', openNew.mock.calls[0]![0].agent!).newChat).toBe(true)
      expect(terminalAgentLaunch(current, 'ssh1', { kind: 'claude' }).newChat).toBeUndefined()
      useSettings.setState({ settings: mergeAppSettings(current, { agents: { ssh1: { claude: { terminalView: 'terminal' } } } }) })
      startConversation({ targetId: 'ssh1', cwd: '/project', agent: 'claude' })
      expect(openNew.mock.calls[1]![0].agent).toEqual({ kind: 'claude' })
    } finally {
      useSettings.setState({ settings: previous })
      openNew.mockRestore()
    }
  })

  it('已有会话：终端在跑时切过去，否则按原 id 续接', () => {
    const previous = useSettings.getState().settings
    useSettings.setState({ settings })
    const focus = vi.fn()
    const openNew = vi.fn()
    useTerminalDock.setState({ focus, openNew })
    useAgentTerminals.setState({ links: { ssh1: { 'claude:live': { termId: 'term-1', cwd: '/repo' } } } })
    openThreadInTerminal('ssh1', '/repo', 'claude', 'live')
    expect(focus).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'ssh1', cwd: '/repo', termId: 'term-1', expanded: true }))
    expect(openNew).not.toHaveBeenCalled()
    // 终端恰好已退出时也改为续接。
    focus.mock.calls[0]![0].onMissing()
    expect(openNew).toHaveBeenLastCalledWith({ targetId: 'ssh1', cwd: '/repo', agent: { kind: 'claude', from: 'live' } })
    openNew.mockClear()
    openThreadInTerminal('ssh1', '/repo', 'claude', 'old')
    expect(openNew).toHaveBeenCalledWith({ targetId: 'ssh1', cwd: '/repo', agent: { kind: 'claude', from: 'old' } })
    useSettings.setState({ settings: previous })
  })

  it('从会话列表接回 Claude 终端聊天时使用主区', () => {
    const previous = useSettings.getState().settings
    const focus = vi.spyOn(useTerminalDock.getState(), 'focus').mockImplementation(() => {})
    try {
      useSettings.setState({ settings: mergeAppSettings(settings, { agents: { ssh1: { claude: { terminalView: 'chat' } } } }) })
      openThreadInTerminal('ssh1', '/repo', 'claude', 'live')
      expect(focus).toHaveBeenCalledWith(expect.objectContaining({ termId: 'term-1', expanded: true }))
    } finally {
      useSettings.setState({ settings: previous })
      focus.mockRestore()
    }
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
  const codex = useCodex.getState()
  const terminals = useAgentTerminals.getState()
  const dock = useTerminalDock.getState()
  const project = { targetId: 'host', cwd: '/work' }
  const info: TermInfo = {
    termId: 'pty', cwd: project.cwd, shell: '/bin/bash', args: [], pid: 1, backend: 'python', supportsResize: true,
    alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 10_000, agent: { kind: 'codex' },
  }

  afterEach(() => {
    useCodex.setState(codex, true)
    useAgentTerminals.setState(terminals, true)
    useTerminalDock.setState(dock, true)
  })

  it('接回没有归属的终端时按临时或正式会话单独建组，保留已有归属', () => {
    const entries = agentTerminalEntries([info, { ...info, termId: 'known', agent: { kind: 'codex', sessionId: 's' } },
      { ...info, termId: 'owned', agent: { kind: 'codex', sessionId: 'inside' } }])
    useAgentTerminals.setState({ entries: { host: entries } })
    useTerminalDock.setState({ owners: { host: { owned: 'group' } }, focus: vi.fn() })
    for (const { termId } of entries) focusAgentConversation('host', '/work', 'codex', termId)
    expect(useTerminalDock.getState().owners.host).toEqual({
      pty: pendingScope('host', '/work', 'pty'), known: threadTerminalScope('host', '/work', 'codex', 's'), owned: 'group',
    })
  })

  it('在对话中继续只用当前终端的认领结果，不按更新时间误取聊天或其他终端', async () => {
    const forkThread = vi.fn(async () => true)
    const chat = { id: 'chat', agent: 'codex' as const, title: 'chat', preview: '', cwd: '/work', source: 'appServer', createdAt: 15_000, updatedAt: 15_000 }
    useCodex.setState({
      currentTargetId: 'host', currentCwd: '/work', forkThread, refreshThreads: vi.fn(async () => {}),
      threadLists: { [threadListKey(project)]: {
        ...project, loading: false, error: null, threads: [chat, { ...chat, source: 'cli', id: 'other' }],
      } },
    })
    terminals.setEntries('host', agentTerminalEntries([info, { ...info, termId: 'second', agent: { kind: 'codex', from: 'other' } }]))
    expect(await continueTerminalInChat('host', '/work', info)).toBeTruthy()
    expect(forkThread).not.toHaveBeenCalled()
    useAgentTerminals.setState({ bindings: { host: { pty: 'mine' } } })
    expect(await continueTerminalInChat('host', '/work', info)).toBeNull()
    expect(forkThread).toHaveBeenCalledExactlyOnceWith('mine', 'codex')
  })

  it('已有会话直接按 ID 继续；刷新时用户切走后不得在新项目创建分支', async () => {
    const forkThread = vi.fn(async () => true)
    const refreshThreads = vi.fn(async () => { useCodex.setState({ currentCwd: '/other' }) })
    useCodex.setState({ currentTargetId: 'host', currentCwd: '/work', forkThread, refreshThreads })
    expect(await continueTerminalInChat('host', '/work', { ...info, agent: { kind: 'claude', sessionId: 'sid' } })).toBeNull()
    expect(forkThread).toHaveBeenCalledExactlyOnceWith('sid', 'claude')
    expect(await continueTerminalInChat('host', '/work', info)).toBeTruthy()
    expect(forkThread).toHaveBeenCalledTimes(1)
  })
})
