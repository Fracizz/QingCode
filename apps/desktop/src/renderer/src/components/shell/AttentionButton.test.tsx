// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ThreadAttentionEntry } from '@qn/protocol'
import { LOCAL_TARGET } from '../../../../shared/backendApi'
import { useCodex } from '../../store/codex'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { TooltipProvider } from '../primitives'
import { AttentionButton } from './AttentionButton'

const attention = vi.hoisted(() => ({ snapshot: {} as Record<string, unknown[]> }))
vi.mock('../../store/threadAttention', () => ({ useAttention: (select: (value: unknown) => unknown) => select(attention.snapshot) }))

const entry = (threadId: string, value: Partial<ThreadAttentionEntry>): ThreadAttentionEntry =>
  ({ agent: 'codex', threadId, at: Date.now(), approvals: 0, questions: 0, failed: false, ...value })
const project = { id: 'p', targetId: 'local', name: 'App', path: '/repo', lastOpenedAt: 0, trusted: true }
const thread = { id: 'a', title: '补测试', preview: '', cwd: '/repo', updatedAt: 1, agent: 'codex' as const }
const originals = { codex: useCodex.getState(), projects: useProjects.getState(), targets: useTargets.getState() }
const refreshThreads = vi.fn(async () => undefined)
const onOpen = vi.fn()
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
const render = () => act(() => root.render(<TooltipProvider><AttentionButton onOpen={onOpen} /></TooltipProvider>))
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
const openMenu = () => act(() => host.querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.clearAllMocks()
  useTargets.setState({ targets: [LOCAL_TARGET] })
  useProjects.setState({ byTarget: { local: { projects: [project], loading: false, error: null } } })
  useCodex.setState({ refreshThreads, threadLists: { list: { targetId: 'local', cwd: '/repo', threads: [thread], loading: false, error: null } } })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useCodex.setState(originals.codex, true)
  useProjects.setState(originals.projects, true)
  useTargets.setState(originals.targets, true)
  vi.unstubAllGlobals()
})

it('没有待处理的对话时不占位置', async () => {
  attention.snapshot = {}
  await render()
  expect(host.querySelector('button')).toBeNull()
})

it('写明标题、原因和项目，点按打开对应的对话', async () => {
  attention.snapshot = { local: [entry('a', { approvals: 1 })] }
  await render()
  expect(host.querySelector('button')?.textContent).toContain('1 个对话需要处理')
  await openMenu()
  expect(items()[0]?.textContent).toContain('补测试待审批 · App · 本机')
  expect(refreshThreads).not.toHaveBeenCalled()
  await act(() => items()[0]!.click())
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(project, thread)
})

it('对话列表还没加载时补读一次，仍找不到就提示从项目打开', async () => {
  attention.snapshot = { local: [entry('unlisted-thread', { failed: true })] }
  await render()
  await openMenu()
  expect(refreshThreads).toHaveBeenCalledExactlyOnceWith({ targetId: 'local', cwd: null }, { quiet: true })
  expect(items()[0]?.textContent).toContain('对话 unlisted')
  await act(() => items()[0]!.click())
  expect(onOpen).not.toHaveBeenCalled()
  expect(useTargets.getState().notice).toContain('没有读到这条对话')
})
