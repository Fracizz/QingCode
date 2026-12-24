import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { useSettings } from '../settings/settingsStore'
import { defaultAppSettings, mergeAppSettings } from '../settings/settingsModel'
import { useAgentTerminals } from './agentTerminals'
import { currentTerminalScope, isTerminalDockExpanded, threadTerminalScope, useTerminalDock } from './dockState'
import { openListedThread } from './openListedThread'

const targetId = 'host'
const cwd = '/repo'
const thread = { agent: 'codex', id: 'sid', cwd, title: '整理记录', preview: '', updatedAt: 1 } as const
const openThread = vi.fn(async () => {})
const originals = {
  codex: useCodex.getState(), dock: useDock.getState(), terminals: useAgentTerminals.getState(),
  panel: useTerminalDock.getState(), settings: useSettings.getState(),
}

beforeEach(() => {
  openThread.mockClear()
  useDock.setState({ view: 'chat' })
  useCodex.setState({ currentTargetId: targetId, currentCwd: cwd, currentAgent: 'codex', currentThreadId: thread.id, openThread })
})

afterEach(() => {
  useCodex.setState(originals.codex, true)
  useDock.setState(originals.dock, true)
  useAgentTerminals.setState(originals.terminals, true)
  useTerminalDock.setState(originals.panel, true)
  useSettings.setState(originals.settings, true)
})

it.each(['codex', 'pi', 'claude'] as const)('列表选择 %s 对话时优先接回活终端，失效后再打开原记录', (agent) => {
  useSettings.setState({ settings: defaultAppSettings() })
  const scope = threadTerminalScope(targetId, cwd, agent, 'next')
  const termId = 'active'
  useTerminalDock.setState({ owners: { [targetId]: { [termId]: scope, shell: scope } } })
  useAgentTerminals.setState({ links: { [targetId]: { [agent + ':next']: { termId, cwd } } } })
  expect(openListedThread({ ...thread, id: 'next', agent })).toBe(termId)
  expect(openThread).not.toHaveBeenCalled()
  expect(currentTerminalScope(useCodex.getState())).toBe(scope)
  const { focusRequest, owners } = useTerminalDock.getState()
  expect(focusRequest).toMatchObject({ targetId, cwd, termId, scope })
  expect(owners[targetId]?.shell).toBe(scope)
  focusRequest?.onMissing?.()
  expect(openThread).toHaveBeenCalledExactlyOnceWith('next', agent)
})

it('Claude 终端聊天失效后按原 ID 续接，不循环聚焦旧标签', () => {
  useSettings.setState({ settings: mergeAppSettings(defaultAppSettings(), { agents: { [targetId]: { claude: { terminalView: 'chat' } } } }) })
  useAgentTerminals.setState({ links: { [targetId]: { 'claude:sid': { termId: 'stale', cwd } } } })
  const openNew = vi.fn()
  useTerminalDock.setState({ openNew })
  openListedThread({ ...thread, agent: 'claude' })
  useTerminalDock.getState().focusRequest?.onMissing?.()
  expect(openThread).not.toHaveBeenCalled()
  expect(openNew).toHaveBeenCalledExactlyOnceWith({ targetId, cwd, agent: { kind: 'claude', from: thread.id } })
})

it('终端查找期间切换项目，旧请求失效也不会在新项目打开会话', () => {
  useAgentTerminals.setState({ links: { [targetId]: { 'codex:sid': { termId: 'stale', cwd } } } })
  openListedThread(thread)
  const onMissing = useTerminalDock.getState().focusRequest?.onMissing
  expect(onMissing).toBeDefined()
  useCodex.setState({ currentCwd: '/another' })
  onMissing?.()
  expect(openThread).not.toHaveBeenCalled()
})

it('选中被最大化面板遮住的当前对话时收起面板，不重载内容', () => {
  const scope = currentTerminalScope(useCodex.getState())
  useTerminalDock.setState({ openScopes: new Set([scope]), preferences: { [scope]: { expanded: true } } })
  expect(isTerminalDockExpanded()).toBe(true)
  openListedThread(thread)
  expect(isTerminalDockExpanded()).toBe(false)
  expect(openThread).not.toHaveBeenCalled()
  openListedThread({ ...thread, id: 'next' })
  expect(openThread).toHaveBeenCalledExactlyOnceWith('next', thread.agent)
})

it('在原会话组中最大化 Shell 后，选中原聊天时收起终端并载入记录', () => {
  const scope = threadTerminalScope(targetId, cwd, thread.agent, thread.id)
  useCodex.setState({ currentThreadId: null, draftTerminalScope: scope })
  useTerminalDock.setState({ openScopes: new Set([scope]), preferences: { [scope]: { expanded: true, activeId: 'shell' } } })
  openListedThread(thread)
  expect(isTerminalDockExpanded()).toBe(false)
  expect(openThread).toHaveBeenCalledExactlyOnceWith(thread.id, thread.agent)
})
