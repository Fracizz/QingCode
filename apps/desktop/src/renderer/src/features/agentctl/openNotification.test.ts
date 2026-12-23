import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useCodex } from '../../store/codex'
import { newSideChat, threadListKey } from '../../store/codexState'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { useAgentTerminals } from '../terminal/agentTerminals'
import { useTerminalDock } from '../terminal/dockState'
import { openNotification } from './openNotification'

const initial = [useCodex, useProjects, useTargets, useAgentTerminals, useTerminalDock].map((store) => [store, store.getState()] as const)
const openThread = vi.fn(async (threadId: string, agent = useCodex.getState().currentAgent) => {
  useCodex.setState({ currentThreadId: threadId, currentAgent: agent })
})
const selectSideChat = vi.fn()
const select = vi.fn(async (project: { targetId: string; path: string }) => {
  useCodex.setState({ currentTargetId: project.targetId, currentCwd: project.path, currentThreadId: null })
})
const focus = vi.fn()
const click = async (link: object) => {
  openNotification(JSON.stringify(link))
  await vi.waitFor(() => undefined)
}

beforeEach(() => {
  vi.clearAllMocks()
  const main = { targetId: 'host', agent: 'codex' as const, threadId: 'main' }
  useTargets.setState({
    selectedId: 'host',
    targets: [{ id: 'host', kind: 'ssh', name: '主机', host: 'example', port: 22, username: 'dev', auth: { kind: 'agent' } }],
  })
  useProjects.setState({ select, byTarget: { host: { projects: [{ id: 'p', targetId: 'host', name: 'p', path: '/work' }] } } } as never)
  useCodex.setState({
    openThread, selectSideChat, currentTargetId: 'host', currentCwd: '/other', currentThreadId: null,
    threadLists: { [threadListKey({ targetId: 'host', cwd: '/work' })]: {
      targetId: 'host', cwd: '/work', loading: false, error: null,
      // 会话自己的目录是子目录，仍应回到列出它的项目。
      threads: [{ id: 'main', title: '主聊', agent: 'codex', preview: '', cwd: '/work/sub', updatedAt: 1 }],
    } } as never,
    sideChats: { [JSON.stringify(['host', '/work', 'codex', 'main'])]: { ...newSideChat(main, '/work'), threadId: 'side', open: false } },
  })
  useTerminalDock.setState({ focus })
})

afterEach(() => {
  for (const [store, state] of initial) (store.setState as (value: unknown, replace: true) => void)(state, true)
})

it('点击对话通知先切到所在项目再打开对话', async () => {
  await click({ targetId: 'host', agent: 'codex', threadId: 'main' })
  expect(select).toHaveBeenCalledWith(expect.objectContaining({ id: 'p' }))
  expect(openThread).toHaveBeenCalledExactlyOnceWith('main', 'codex')
  expect(selectSideChat).not.toHaveBeenCalled()
})

it('侧聊通知打开主聊并展开侧聊', async () => {
  await click({ targetId: 'host', agent: 'codex', threadId: 'side' })
  expect(openThread).toHaveBeenCalledExactlyOnceWith('main', 'codex')
  expect(selectSideChat).toHaveBeenCalledExactlyOnceWith(JSON.stringify(['host', '/work', 'codex', 'main']))
})

it('终端仍在时切到终端，已退出时改为打开关联的对话', async () => {
  const link = { targetId: 'host', termId: 'term', agent: 'codex', threadId: 'main' }
  useAgentTerminals.setState({ entries: { host: [{ termId: 'term', cwd: '/work', windows: false, kind: 'codex', startedAt: 1 }] } })
  await click(link)
  expect(focus).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'host', cwd: '/work', termId: 'term' }))
  expect(openThread).not.toHaveBeenCalled()
  useAgentTerminals.setState({ entries: { host: [] } })
  await click(link)
  expect(openThread).toHaveBeenCalledExactlyOnceWith('main', 'codex')
})

it('目标已删除或内容无效时不跳转', async () => {
  await click({ targetId: 'gone', agent: 'codex', threadId: 'main' })
  openNotification('not json')
  openNotification('null')
  expect(openThread).not.toHaveBeenCalled()
  expect(focus).not.toHaveBeenCalled()
})
