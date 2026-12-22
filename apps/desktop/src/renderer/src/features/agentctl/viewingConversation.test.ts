import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useBrowserPreview } from '../../store/browserPreview'
import { useCodex } from '../../store/codex'
import { currentChatKey, newSideChat } from '../../store/codexState'
import { useDock } from '../../store/dock'
import { useSettings } from '../settings/settingsStore'
import { useSettingsDialog } from '../settings/dialogState'
import { useAgentTerminals } from '../terminal/agentTerminals'
import { currentTerminalScope, useTerminalDock } from '../terminal/dockState'
import { installAgentUiEvents } from './agentUiEvents'
import { isChatResultInSidebar, isTerminalResultInSidebar, isViewingChat, isViewingTerminal } from './viewingConversation'

const listeners = vi.hoisted(() => new Map<string, Array<(event: unknown) => void>>())
vi.mock('../../lib/backend', () => ({
  on: (name: string, listener: (event: unknown) => void) => listeners.set(name, [...listeners.get(name) ?? [], listener]),
}))
vi.mock('../workspace/openers', () => ({ openFile: vi.fn() }))

const stores = [useAgentTerminals, useBrowserPreview, useCodex, useDock, useSettings, useSettingsDialog, useTerminalDock]
const initial = stores.map((store) => [store, store.getState()] as const)
const main = { targetId: 'local', agent: 'codex' as const, threadId: 'main' }
const side = { ...main, threadId: 'side' }
let focused = true
/** 侧栏里能显示「有新结果」的会话行。 */
let resultRows: string[] = []

beforeEach(() => {
  focused = true
  resultRows = []
  vi.stubGlobal('CSS', { escape: (value: string) => value })
  vi.stubGlobal('document', {
    hidden: false, hasFocus: () => focused,
    querySelector: (selector: string) => resultRows.some((id) => selector === `[data-result-row="${id}"]`) ? {} : null,
  })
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

it('侧栏已标出新结果才算看得到，窗口在后台、设置页打开、没有对应行或侧聊都不算', () => {
  const other = { ...main, threadId: 'other' }
  expect(isChatResultInSidebar(other)).toBe(false)
  resultRows = ['local/codex:other', 'local/codex:main', 'local/codex:side']
  expect(isChatResultInSidebar(other)).toBe(true)
  expect(isChatResultInSidebar({ ...other, targetId: 'remote' })).toBe(false)
  // 当前主聊和临时侧聊完成时直接记为已读，侧栏不会有标记。
  expect(isChatResultInSidebar(main)).toBe(false)
  expect(isChatResultInSidebar(side)).toBe(false)
  useSettingsDialog.setState({ open: true })
  expect(isChatResultInSidebar(other)).toBe(false)
  useSettingsDialog.setState({ open: false })
  focused = false
  expect(isChatResultInSidebar(other)).toBe(false)
})

it('终端按占位行或关联的会话行判断', () => {
  expect(isTerminalResultInSidebar('local', 'c')).toBe(false)
  resultRows = ['local/term:c']
  expect(isTerminalResultInSidebar('local', 'c')).toBe(true)
  resultRows = ['local/claude:cli']
  expect(isTerminalResultInSidebar('local', 'c')).toBe(false)
  useAgentTerminals.setState({ links: { local: { 'claude:cli': { termId: 'c', cwd: '/p' } } } })
  expect(isTerminalResultInSidebar('local', 'c')).toBe(true)
  focused = false
  expect(isTerminalResultInSidebar('local', 'c')).toBe(false)
})

it('正看着时不提醒完成，出错和审批照常提醒，切走后恢复完成提醒', () => {
  const showChatNotification = vi.fn()
  vi.stubGlobal('window', { qn: { showChatNotification } })
  useSettings.setState(({ settings }) => ({ settings: { ...settings, general: { ...settings.general, chatNotifications: true } } }))
  openTerminal(false)
  installAgentUiEvents()
  const turn = (id: string, status: string, threadId = 'main') => listeners.get('codex.recv')!.forEach((send) => send({
    targetId: 'local', seq: 1, msg: { method: 'turn/completed', params: { threadId, turn: { id, status } } },
  }))
  const terminal = (status: object) => listeners.get('server.evt')!.forEach((send) => send({
    targetId: 'local', name: 'term.activity', payload: { termId: 'a', status, agent: { kind: 'claude' } },
  }))
  turn('1', 'completed')
  terminal({ state: 'working' })
  terminal({ state: 'done' })
  resultRows = ['local/codex:other']
  turn('4', 'completed', 'other')
  expect(showChatNotification).not.toHaveBeenCalled()
  // 侧栏收起或项目折叠后没有标记，完成仍要提醒；侧栏有标记时出错也照常提醒。
  resultRows = []
  turn('5', 'completed', 'other')
  resultRows = ['local/codex:other']
  turn('6', 'failed', 'other')
  expect(showChatNotification.mock.calls.map(([body]) => body)).toEqual(['Codex 已完成本轮任务', 'Codex 运行出错，本轮已停止'])
  showChatNotification.mockClear()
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
