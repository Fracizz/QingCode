import { expect, it, vi } from 'vitest'
import { useCodex } from '../../store/codex'
import { useAgentTerminals } from '../terminal/agentTerminals'
import { newSideChat, threadListKey } from '../../store/codexState'
import { useSettings } from '../settings/settingsStore'
import { installAgentUiEvents } from './agentUiEvents'

const listeners = vi.hoisted(() => new Map<string, Array<(event: unknown) => void>>())
vi.mock('../../lib/backend', () => ({
  on: (name: string, listener: (event: unknown) => void) => listeners.set(name, [...listeners.get(name) ?? [], listener]),
}))
vi.mock('../workspace/openers', () => ({ openFile: vi.fn() }))

it('主聊、侧聊和终端共用通知开关并带上对话标题，关闭后立即停止发送', () => {
  const previous = useSettings.getState()
  const previousCodex = useCodex.getState()
  const previousTerminals = useAgentTerminals.getState()
  const thread = (id: string, title: string) => ({ id, title, agent: 'codex' as const, preview: '', cwd: 'D:/p', updatedAt: 1 })
  const main = { targetId: 'local', agent: 'codex' as const, threadId: 'main' }
  useCodex.setState({
    threadLists: {
      [threadListKey({ targetId: 'other', cwd: 'D:/p' })]: { targetId: 'other', threads: [thread('main', '别的目标')] },
      [threadListKey({ targetId: 'local', cwd: 'D:/p' })]: {
        targetId: 'local', threads: [thread('main', '修复\n登录'), thread('cli', '终端对话'), thread('long', '长'.repeat(80))],
      },
    } as never,
    sideChats: { side: { ...newSideChat(main, 'D:/p'), threadId: 'side', firstMessage: '> 引用\n侧聊问题' } },
  })
  useAgentTerminals.setState({ links: { local: { 'codex:cli': { termId: 'shell', cwd: 'D:/p' } } } })
  const showChatNotification = vi.fn()
  vi.stubGlobal('window', { qn: { showChatNotification } })
  const toggle = (chatNotifications: boolean) => useSettings.setState(({ settings }) => ({
    settings: { ...settings, general: { ...settings.general, chatNotifications } },
  }))
  const complete = (threadId: string) => listeners.get('codex.recv')!.forEach((send) => send({
    targetId: 'local', seq: 1,
    msg: { method: 'turn/completed', params: { threadId, turn: { id: 'turn', status: 'completed' } } },
  }))
  try {
    installAgentUiEvents()
    installAgentUiEvents()
    complete('before')
    toggle(true)
    complete('main')
    complete('side')
    complete('long')
    complete('unknown')
    listeners.get('server.evt')!.forEach((send) => send({
      targetId: 'local', name: 'term.activity', payload: { termId: 'shell', status: { state: 'blocked', kind: 'permission' } },
    }))
    toggle(false)
    complete('after')
    expect(showChatNotification.mock.calls).toEqual([
      ['Codex · 本轮对话已完成', '修复 登录'],
      ['Codex · 本轮对话已完成', '侧聊问题'],
      ['Codex · 本轮对话已完成', `${'长'.repeat(60)}…`],
      ['Codex · 本轮对话已完成', undefined],
      ['终端 · 等待审批', '终端对话'],
    ])
  } finally {
    useSettings.setState(previous)
    useCodex.setState(previousCodex)
    useAgentTerminals.setState(previousTerminals)
    vi.unstubAllGlobals()
  }
})
