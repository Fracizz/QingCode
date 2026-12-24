// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../../lib/backend', () => ({
  call: vi.fn(async () => undefined),
  on: () => () => {},
  onBackendRestart: () => () => {},
  BackendCallError: class extends Error {},
}))
vi.mock('../workspace/serverCall', () => ({ onServerEvt: () => () => {}, serverCall: vi.fn() }))

const { useCodex } = await import('../../store/codex')
const { useTargets } = await import('../../store/targets')
const { defaultAppSettings, mergeAppSettings } = await import('../settings/settingsModel')
const { useSettings } = await import('../settings/settingsStore')
const { startConversation } = await import('./agentConversation')
const { useAutoAgent } = await import('./autoAgent')
const { terminalScope, useTerminalDock } = await import('./dockState')
const { useAutoAgentFallback } = await import('./useAutoAgentFallback')

const project = { targetId: 'local', cwd: '/project' }
const { ensureOpen } = useCodex.getState()
let root: Root
let fail: () => void
const Probe = ({ empty = true }: { empty?: boolean }) => {
  useAutoAgentFallback(true, empty)
  return null
}
const agents = (codex: string, claude = 'ready') =>
  ({ local: { codex: { state: codex }, claude: { state: claude }, pi: { state: 'unavailable' } } }) as never
const launched = () => useTerminalDock.getState().newRequest?.agent?.kind

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  useSettings.setState({ settings: defaultAppSettings(), loaded: true })
  useTargets.setState({ states: { local: { id: 'local', state: 'ready' } } } as never)
  useTerminalDock.setState({ openScopes: new Set(), preferences: {}, owners: {}, newRequest: null, focusRequest: null, launches: [] })
  useAutoAgent.setState({ request: null })
  useCodex.setState({
    currentTargetId: 'local', currentCwd: '/project', currentThreadId: null, openingThread: null, notice: null, agents: agents('ready'),
    ensureOpen: vi.fn(() => new Promise<boolean>((resolve) => {
      fail = () => {
        useCodex.setState({ agents: agents('error') })
        resolve(false)
      }
    })),
  })
  root = createRoot(document.createElement('div'))
  await act(() => root.render(<Probe />))
})
afterEach(async () => {
  await act(() => root.unmount())
  useCodex.setState({ ensureOpen })
  vi.unstubAllGlobals()
})

it('自动选中的 Codex 启动失败后改用 Claude 的 SDK 对话，不启动终端', async () => {
  await act(() => { expect(startConversation(project)).toBe('draft') })
  await act(() => fail())
  expect(useCodex.getState().currentAgent).toBe('claude')
  expect(launched()).toBeUndefined()
  expect(useCodex.getState().notice).toBe('Codex 启动失败，已自动改用 Claude')
})

const chooseTerminalChat = () => useSettings.setState({
  settings: mergeAppSettings(defaultAppSettings(), { agents: { local: { claude: { terminalView: 'chat' } } } }),
})

it('Claude 使用终端聊天时，Codex 启动失败后只启动一次终端并提示', async () => {
  chooseTerminalChat()
  // 点击前正显示最大化的终端对话。
  const scope = terminalScope('local', '/project')
  useTerminalDock.setState({ openScopes: new Set([scope]), preferences: { [scope]: { expanded: true } } })
  await act(() => { expect(startConversation(project)).toBe('draft') })
  expect(useCodex.getState().ensureOpen).toHaveBeenCalledExactlyOnceWith('local', 'codex')
  expect(launched()).toBeUndefined()
  await act(() => fail())
  expect(launched()).toBe('claude')
  expect(useTerminalDock.getState().launches).toHaveLength(1)
  expect(useCodex.getState().notice).toBe('Codex 启动失败，已自动改用 Claude')
  expect(useAutoAgent.getState().request).toBeNull()
})

it('下一个 Agent 还在检测时，等它就绪再切换', async () => {
  chooseTerminalChat()
  useCodex.setState({ agents: agents('ready', 'checking') })
  await act(() => { startConversation(project) })
  await act(() => useCodex.setState({ agents: agents('error', 'checking') }))
  expect(launched()).toBeUndefined()
  await act(() => useCodex.setState({ agents: agents('error', 'ready') }))
  expect(launched()).toBe('claude')
})

it('已输入内容后不再切换', async () => {
  await act(() => { startConversation(project) })
  await act(() => root.render(<Probe empty={false} />))
  await act(() => fail())
  await act(() => root.render(<Probe />))
  expect(launched()).toBeUndefined()
})

it('手动选了 Agent 或离开项目后不再切换', async () => {
  await act(() => { startConversation(project) })
  await act(() => useCodex.getState().setDraftAgent('codex'))
  await act(() => fail())
  expect(launched()).toBeUndefined()

  useCodex.setState({ agents: agents('ready') })
  await act(() => { startConversation(project) })
  await act(() => useCodex.getState().setContext('local', '/other'))
  await act(() => fail())
  expect(launched()).toBeUndefined()
})

it('指定了默认 Agent，或没有点新建对话时，不自动切换', async () => {
  useSettings.setState({ settings: { ...defaultAppSettings(), defaultAgents: { local: 'codex' } } })
  await act(() => { startConversation(project) })
  await act(() => useCodex.setState({ agents: agents('error') }))
  expect(launched()).toBeUndefined()

  useSettings.setState({ settings: defaultAppSettings() })
  useCodex.setState({ agents: agents('ready') })
  await act(() => useCodex.setState({ agents: agents('error') }))
  expect(launched()).toBeUndefined()
})
