// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useCodex } from '../../store/codex'
import { currentChatKey, newSideChat } from '../../store/codexState'
import { useDock } from '../../store/dock'
import { useThreadPrefs } from '../../store/threadPrefs'
import { useSettingsDialog } from '../settings/dialogState'
import { useAgentTerminals } from '../terminal/agentTerminals'
import { currentTerminalScope, useTerminalDock } from '../terminal/dockState'
import { readingThread } from './viewingConversation'
import { trackVisibleResults } from './visibleResults'

vi.mock('../../lib/backend', () => ({ on: () => () => {}, call: vi.fn(async () => ({})) }))

const main = { targetId: 'local', agent: 'claude' as const, threadId: 'main' }
const stores = [useCodex, useDock, useThreadPrefs, useAgentTerminals, useTerminalDock, useSettingsDialog]
const initial = stores.map((store) => [store, store.getState()] as const)
const unread = () => Object.keys(useThreadPrefs.getState().byTarget.local!.unread)
let stop: (() => void) | undefined

beforeEach(() => {
  vi.stubGlobal('qn', { platform: 'win32' })
  vi.spyOn(document, 'hasFocus').mockReturnValue(false)
  useCodex.setState({ currentTargetId: 'local', currentAgent: main.agent, currentThreadId: main.threadId, currentCwd: '/p' })
  useDock.setState({ view: 'chat' })
})

afterEach(() => {
  stop?.()
  stop = undefined
  for (const [store, state] of initial) (store.setState as (state: unknown, replace: true) => void)(state, true)
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('最小化时保留未读，回到前台并关闭设置后只读当前主聊和侧聊', () => {
  const side = { ...newSideChat(main, '/p'), threadId: 'side', open: true }
  useCodex.setState({ sideChats: { [currentChatKey(useCodex.getState())]: side } })
  stop = trackVisibleResults()
  expect(readingThread(useCodex.getState(), main)).toBe(false)
  useThreadPrefs.getState().replaceUnread('local', ['claude:main', 'claude:side', 'pi:other'])
  useSettingsDialog.setState({ open: true })
  vi.mocked(document.hasFocus).mockReturnValue(true)
  window.dispatchEvent(new Event('focus'))
  expect(unread()).toHaveLength(3)
  useSettingsDialog.setState({ open: false })
  expect(unread()).toEqual(['pi:other'])
  expect(readingThread(useCodex.getState(), main)).toBe(true)
})

it('窗口恢复时只标记可见的已完成终端，收起全屏终端后再读主聊', () => {
  const scope = currentTerminalScope(useCodex.getState())
  useTerminalDock.setState({ openScopes: new Set([scope]), preferences: { [scope]: { expanded: true, activeId: 'a' } } })
  stop = trackVisibleResults()
  useThreadPrefs.getState().setUnread('local', 'claude:main', true)
  const done = { state: 'done', source: 'hook' } as const
  useAgentTerminals.setState({ status: { local: { a: done, b: done } } })
  vi.mocked(document.hasFocus).mockReturnValue(true)
  document.dispatchEvent(new Event('visibilitychange'))
  expect(useAgentTerminals.getState().seen.local).toEqual({ a: true })
  expect(unread()).toEqual(['claude:main'])
  useTerminalDock.setState({ openScopes: new Set() })
  expect(unread()).toEqual([])
})

it('网页版维持原有的阅读判断，不订阅桌面窗口事件', () => {
  vi.stubGlobal('qn', { web: { desktopName: 'host' } })
  expect(trackVisibleResults()).toBeUndefined()
  expect(readingThread(useCodex.getState(), main)).toBe(true)
})
