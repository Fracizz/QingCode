import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useBrowserPreview } from '../../store/browserPreview'
import { useCodex } from '../../store/codex'
import { currentChatKey, newSideChat } from '../../store/codexState'
import { useDock } from '../../store/dock'
import { useSettings } from '../settings/settingsStore'
import { useSettingsDialog } from '../settings/dialogState'
import { currentTerminalScope, useTerminalDock } from '../terminal/dockState'
import { installAgentUiEvents } from './agentUiEvents'
import { isViewingChat, isViewingTerminal } from './viewingConversation'

const listeners = vi.hoisted(() => new Map<string, Array<(event: unknown) => void>>())
vi.mock('../../lib/backend', () => ({
  on: (name: string, listener: (event: unknown) => void) => listeners.set(name, [...listeners.get(name) ?? [], listener]),
}))
vi.mock('../workspace/openers', () => ({ openFile: vi.fn() }))

const stores = [useBrowserPreview, useCodex, useDock, useSettings, useSettingsDialog, useTerminalDock]
const initial = stores.map((store) => [store, store.getState()] as const)
const main = { targetId: 'local', agent: 'codex' as const, threadId: 'main' }
const side = { ...main, threadId: 'side' }
let focused = true

beforeEach(() => {
  focused = true
  vi.stubGlobal('document', { hidden: false, hasFocus: () => focused })
  useCodex.setState({ currentTargetId: 'local', currentCwd: '/p', currentAgent: 'codex', currentThreadId: 'main', openingThread: null })
  useCodex.setState({ sideChats: { [currentChatKey(useCodex.getState())]: { ...newSideChat(main, '/p'), threadId: 'side', open: true } } })
  useDock.setState({ view: 'chat' })
})

afterEach(() => {
  for (const [store, state] of initial) (store.setState as (value: unknown, replace: true) => void)(state, true)
  vi.unstubAllGlobals()
})

function openTerminal(expanded: boolean) {
  const scope = currentTerminalScope(useCodex.getState())
  useTerminalDock.setState({
    openScopes: new Set([scope]),
    preferences: { [scope]: { expanded, activeId: 'a', splits: [{ ids: ['a', 'b'], direction: 'row' }] } },
  })
}

it('只有窗口在前台且对话或侧聊真正显示时才算正在看', () => {
  expect(isViewingChat(main)).toBe(true)
  expect(isViewingChat(side)).toBe(true)
  expect(isViewingChat({ ...main, threadId: 'other' })).toBe(false)
  expect(isViewingChat({ ...main, targetId: 'other' })).toBe(false)
  useDock.setState({ view: 'schedules' })
  expect(isViewingChat(main)).toBe(false)
  useDock.setState({ view: 'chat' })
  useSettingsDialog.setState({ open: true })
  expect(isViewingChat(main)).toBe(false)
  useSettingsDialog.setState({ open: false })
  openTerminal(true)
  expect(isViewingChat(main)).toBe(false)
  openTerminal(false)
  expect(isViewingChat(main)).toBe(true)
  focused = false
  expect(isViewingChat(main)).toBe(false)
})

it('终端按当前标签和同组分屏判断，面板收起后不算', () => {
  expect(isViewingTerminal('local', 'a')).toBe(false)
  openTerminal(true)
  expect(isViewingTerminal('local', 'a')).toBe(true)
  expect(isViewingTerminal('local', 'b')).toBe(true)
  expect(isViewingTerminal('local', 'c')).toBe(false)
  expect(isViewingTerminal('other', 'a')).toBe(false)
  focused = false
  expect(isViewingTerminal('local', 'a')).toBe(false)
})

it('正看着时不提醒完成，出错和审批照常提醒，切走后恢复完成提醒', () => {
  const showChatNotification = vi.fn()
  vi.stubGlobal('window', { qn: { showChatNotification } })
  useSettings.setState(({ settings }) => ({ settings: { ...settings, general: { ...settings.general, chatNotifications: true } } }))
  openTerminal(false)
  installAgentUiEvents()
  const turn = (id: string, status: string) => listeners.get('codex.recv')!.forEach((send) => send({
    targetId: 'local', seq: 1, msg: { method: 'turn/completed', params: { threadId: 'main', turn: { id, status } } },
  }))
  const terminal = (status: object) => listeners.get('server.evt')!.forEach((send) => send({
    targetId: 'local', name: 'term.activity', payload: { termId: 'a', status, agent: { kind: 'claude' } },
  }))
  turn('1', 'completed')
  terminal({ state: 'working' })
  terminal({ state: 'done' })
  expect(showChatNotification).not.toHaveBeenCalled()
  turn('2', 'failed')
  terminal({ state: 'blocked', kind: 'permission' })
  focused = false
  turn('3', 'completed')
  terminal({ state: 'working' })
  terminal({ state: 'done' })
  expect(showChatNotification.mock.calls.map(([body]) => body)).toEqual([
    'Codex 运行出错，本轮已停止', 'Claude 等待你审批', 'Codex 已完成本轮任务', 'Claude 已完成本轮任务',
  ])
})
