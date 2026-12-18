import { expect, it, vi } from 'vitest'
import { useSettings } from '../settings/settingsStore'
import { installAgentUiEvents } from './agentUiEvents'

const listeners = vi.hoisted(() => new Map<string, Array<(event: unknown) => void>>())
vi.mock('../../lib/backend', () => ({
  on: (name: string, listener: (event: unknown) => void) => listeners.set(name, [...listeners.get(name) ?? [], listener]),
}))
vi.mock('../workspace/openers', () => ({ openFile: vi.fn() }))

it('主聊、侧聊和终端共用通知开关，关闭后立即停止发送', () => {
  const previous = useSettings.getState()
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
    listeners.get('server.evt')!.forEach((send) => send({
      targetId: 'local', name: 'term.activity', payload: { termId: 'shell', status: { state: 'blocked', kind: 'permission' } },
    }))
    toggle(false)
    complete('after')
    expect(showChatNotification.mock.calls).toEqual([
      ['Codex · 本轮对话已完成'], ['Codex · 本轮对话已完成'], ['终端 · 等待审批'],
    ])
  } finally {
    useSettings.setState(previous)
    vi.unstubAllGlobals()
  }
})
