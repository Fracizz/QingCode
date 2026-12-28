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
import { badgeOverlay } from './badgeOverlay'
import { createBadgeCounter, startChatBadge } from './chatBadge'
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

it('角标默认关闭，有未读对话时也只在手动开启后显示', async () => {
  expect(useChatBadgePreference.getState().enabled).toBe(false)
  useThreadPrefs.getState().setUnread('local', 'pi:a', true)
  stop = startChatBadge()
  await Promise.resolve()
  expect(send.mock.calls).toEqual([[0, undefined]])
  useChatBadgePreference.getState().setEnabled(true)
  await Promise.resolve()
  expect(localStorage.getItem('qn-chat-badge')).toBe('on')
  expect(send).toHaveBeenLastCalledWith(1, undefined)
})

it('关闭消息通知也可显示角标，关闭角标立即清零，重开按当前未读数恢复', async () => {
  useChatBadgePreference.getState().setEnabled(true)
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
  useChatBadgePreference.getState().setEnabled(true)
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
  useChatBadgePreference.getState().setEnabled(true)
  useCodex.setState({ currentTargetId: 'local', currentThreadId: 'a', currentAgent: 'claude' })
  vi.mocked(document.hasFocus).mockReturnValue(true)
  stop = startChatBadge()
  useThreadPrefs.getState().setUnread('local', 'claude:a', true)
  useChatBadgePreference.getState().setEnabled(false)
  await Promise.resolve()
  expect(useThreadPrefs.getState().byTarget.local?.unread).toEqual({ 'claude:a': true })
})

function mockCanvas() {
  vi.stubGlobal('Path2D', class { constructor(readonly path: string) {} })
  const fill = vi.fn()
  const fillRect = vi.fn()
  const translate = vi.fn()
  const scale = vi.fn()
  const ctx = { beginPath() {}, arc() {}, save() {}, translate, scale, restore() {}, fill, fillRect }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D)
  const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,abc')
  return { fill, fillRect, translate, scale, encode }
}

it('Windows 角标按物理像素绘制，超过 99 时保留两个 9，另画加号', () => {
  const { fill, fillRect, translate, scale, encode } = mockCanvas()
  const render = (count: number, dpr = 1) => {
    fill.mockClear()
    fillRect.mockClear()
    translate.mockClear()
    scale.mockClear()
    badgeOverlay(count, dpr)
    return fill.mock.calls.filter(([glyph]) => glyph).map(([glyph]) => glyph.path)
  }
  expect(badgeOverlay(0)).toBeUndefined()
  expect(encode).not.toHaveBeenCalled()
  const [nine] = render(9)
  expect(nine).toBeTruthy()
  expect(encode.mock.contexts[0]).toMatchObject({ width: 16, height: 16 })
  const two = render(2)
  const five = render(5)
  expect(render(25)).toEqual([...two, ...five])
  expect(render(99)).toEqual([nine, nine])
  expect(fillRect).not.toHaveBeenCalled()
  for (const size of [16, 18, 20, 24, 28, 32, 40, 48, 64, 80]) {
    expect(render(100, size / 16)).toEqual([nine, nine])
    expect(encode.mock.contexts.at(-1)).toMatchObject({ width: size, height: size })
    expect(fillRect).toHaveBeenCalledTimes(2)
    // 5 单位宽的字形缩放后，和下一个字符之间至少保留一整列底色。
    const [first, second] = translate.mock.calls.map(([x]) => x)
    const [sx, nextSx] = scale.mock.calls.map(([x]) => x)
    expect(second - (first + 5 * sx)).toBeGreaterThanOrEqual(1)
    for (const [x] of fillRect.mock.calls) expect(x - (second + 5 * nextSx)).toBeGreaterThanOrEqual(1)
  }
})

it('Windows 跨屏后在未读数不变时重画，关闭后不再生成图标', async () => {
  const { encode } = mockCanvas()
  const media = new EventTarget()
  vi.stubGlobal('matchMedia', () => media)
  vi.stubGlobal('devicePixelRatio', 1)
  vi.stubGlobal('qn', { platform: 'win32', setChatBadge: send })
  useChatBadgePreference.getState().setEnabled(true)
  useThreadPrefs.getState().setUnread('local', 'pi:a', true)
  stop = startChatBadge()
  await Promise.resolve()
  expect(encode.mock.contexts.at(-1)).toMatchObject({ width: 16, height: 16 })
  vi.stubGlobal('devicePixelRatio', 1.75)
  media.dispatchEvent(new Event('change'))
  await Promise.resolve()
  expect(encode.mock.contexts.at(-1)).toMatchObject({ width: 28, height: 28 })
  expect(send).toHaveBeenLastCalledWith(1, 'data:image/png;base64,abc')
  useChatBadgePreference.getState().setEnabled(false)
  await Promise.resolve()
  vi.stubGlobal('devicePixelRatio', 2)
  media.dispatchEvent(new Event('change'))
  await Promise.resolve()
  expect(send.mock.calls).toHaveLength(3)
  expect(send).toHaveBeenLastCalledWith(0, undefined)
  expect(encode).toHaveBeenCalledTimes(2)
})
