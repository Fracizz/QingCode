// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { useTargets } from '../../store/targets'
import { threadAttention } from '../../store/threadAttention'
import { useThreadPrefs } from '../../store/threadPrefs'
import { useChatBadgePreference } from '../settings/chatBadgePreference'
import { filterSettings } from '../settings/settingsModel'
import { useSettings } from '../settings/settingsStore'
import { useAgentTerminals } from '../terminal/agentTerminals'
import { badgeOverlay, createBadgeCounter, startChatBadge } from './chatBadge'
import { readingThread } from './viewingConversation'

vi.mock('../../lib/backend', () => ({ on: () => () => {}, call: vi.fn(async () => ({})) }))
const local = { id: 'local', state: 'ready' as const }
const chat = { targetId: 'local', agent: 'claude' as const, threadId: 'a' }
const attention = { agent: chat.agent, threadId: 'a', approvals: 1, questions: 1, failed: false, at: 1 }
const stores = [useCodex, useTargets, useThreadPrefs, useAgentTerminals, useChatBadgePreference, useDock]
const initial = stores.map((store) => [store, store.getState()] as const)
const send = vi.fn()
let stop: (() => void) | undefined

beforeEach(() => {
  vi.stubGlobal('qn', { platform: 'darwin', setChatBadge: send })
  vi.spyOn(document, 'hasFocus').mockReturnValue(false)
  useTargets.setState({ states: { local } })
  useDock.setState({ view: 'chat' })
})

afterEach(() => {
  stop?.()
  stop = undefined
  for (const [store, state] of initial) (store.setState as (state: unknown, replace: true) => void)(state, true)
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  send.mockClear()
})

it('关闭消息通知也可显示角标，关闭角标立即清零，重开按当前未读数恢复', async () => {
  expect(filterSettings('角标').itemIds).toContain('chatBadge')
  expect(useSettings.getState().settings.general.chatNotifications).toBe(false)
  useThreadPrefs.getState().replaceUnread('local', ['codex:a', 'claude:a', 'pi:a'])
  stop = startChatBadge()
  await Promise.resolve()
  expect(send).toHaveBeenLastCalledWith(3, undefined)
  useChatBadgePreference.getState().setEnabled(false)
  await Promise.resolve()
  expect(send).toHaveBeenLastCalledWith(0, undefined)
  expect(localStorage.getItem('qn-chat-badge')).toBe('off')
  useThreadPrefs.getState().setUnread('local', 'pi:a', false)
  await Promise.resolve()
  expect(send).toHaveBeenCalledTimes(2)
  useChatBadgePreference.getState().setEnabled(true)
  await Promise.resolve()
  expect(send).toHaveBeenLastCalledWith(2, undefined)
  expect(useSettings.getState().settings.general.chatNotifications).toBe(false)
  useTargets.setState({ states: {} })
  await Promise.resolve()
  expect(send).toHaveBeenLastCalledWith(0, undefined)
})

it('同名跨主机分开计数，同一对话的失败、审批、提问和终端结果只算一次，排除运行中和已隐藏项', () => {
  useTargets.setState({ states: { local, remote: { ...local, id: 'remote' } } })
  useThreadPrefs.getState().replaceUnread('local', ['claude:a', 'pi:b', 'codex:run', 'codex:hidden'])
  useThreadPrefs.getState().hideLocally('local', 'codex:hidden')
  useThreadPrefs.getState().replaceUnread('remote', ['claude:a'])
  const snapshot = vi.spyOn(threadAttention, 'getSnapshot').mockReturnValue({ local: [
    attention, { ...attention, agent: 'pi', threadId: 'b', approvals: 0, questions: 0, failed: true },
  ] })
  const terminal = { termId: 'shell', kind: 'claude' as const, cwd: '/', startedAt: 1, windows: false, sessionId: 'a' }
  useAgentTerminals.setState({
    entries: { local: [terminal, { ...terminal, kind: 'codex', termId: 'busy', sessionId: 'run' }] },
    status: { local: { shell: { state: 'done', source: 'hook' }, busy: { state: 'working', source: 'program' } } },
  })
  const count = createBadgeCounter()
  expect(count()).toBe(3)
  useThreadPrefs.getState().replaceUnread('local', [])
  useAgentTerminals.getState().markSeen('local', ['shell'])
  expect(count()).toBe(3)
  snapshot.mockReturnValue({})
  expect(count()).toBe(1)
})

it('最小化时选中的对话仍未读，真正查看后清除，离开不重复显示同一待办', async () => {
  useCodex.setState({ currentTargetId: 'local', currentThreadId: 'a', currentAgent: 'claude' })
  expect(readingThread(useCodex.getState(), chat)).toBe(false)
  useThreadPrefs.getState().setUnread('local', 'claude:a', true)
  const snapshot = vi.spyOn(threadAttention, 'getSnapshot').mockReturnValue({ local: [attention] })
  stop = startChatBadge()
  await Promise.resolve()
  expect(send).toHaveBeenLastCalledWith(1, undefined)
  vi.mocked(document.hasFocus).mockReturnValue(true)
  window.dispatchEvent(new Event('focus'))
  await Promise.resolve()
  expect(send).toHaveBeenLastCalledWith(0, undefined)
  expect(useThreadPrefs.getState().byTarget.local?.unread).toEqual({})
  useCodex.setState({ currentThreadId: 'b' })
  await Promise.resolve()
  expect(send).toHaveBeenLastCalledWith(0, undefined)
  snapshot.mockReturnValue({ local: [{ ...attention, at: 2 }] })
  window.dispatchEvent(new Event('focus'))
  await Promise.resolve()
  expect(send).toHaveBeenLastCalledWith(1, undefined)
})

it('切换角标不会改写手动标记的未读状态', async () => {
  useCodex.setState({ currentTargetId: 'local', currentThreadId: 'a', currentAgent: 'claude' })
  vi.mocked(document.hasFocus).mockReturnValue(true)
  stop = startChatBadge()
  useThreadPrefs.getState().setUnread('local', 'claude:a', true)
  useChatBadgePreference.getState().setEnabled(false)
  await Promise.resolve()
  expect(useThreadPrefs.getState().byTarget.local?.unread).toEqual({ 'claude:a': true })
})

it('Windows 角标使用紧凑数字，超过两位显示 99+', () => {
  const fillText = vi.fn()
  const canvas = { beginPath() {}, arc() {}, fill() {}, fillText }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(canvas as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,abc')
  for (const total of [1, 25, 99, 100]) badgeOverlay(total)
  expect(fillText.mock.calls.map(([text]) => text)).toEqual(['1', '25', '99', '99+'])
})
