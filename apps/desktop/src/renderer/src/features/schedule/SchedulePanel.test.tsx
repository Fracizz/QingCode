// @vitest-environment jsdom
import type { ScheduleSummary } from '@qn/protocol'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { useCodex } from '../../store/codex'
import { threadListKey } from '../../store/codexState'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { SchedulePanel } from './SchedulePanel'

const call = vi.hoisted(() => vi.fn())
vi.mock('../../lib/backend', () => ({ call, BackendCallError: Error }))
vi.mock('../workspace/serverCall', () => ({ onServerEvt: () => () => {} }))

const workspace = { id: 'work', targetId: 'local', path: '/work', name: '当前项目', trusted: true, lastOpenedAt: 0 }
const other = { ...workspace, id: 'other', path: '/other', name: '另一个项目' }
const untrusted = { ...workspace, id: 'outside', path: '/outside', name: '未信任项目', trusted: false }

function seedProjects() {
  useTargets.setState({ targets: [{ id: 'local', kind: 'local', name: '本机' }], states: { local: { id: 'local', state: 'ready' } } })
  useProjects.setState({ byTarget: { local: { projects: [workspace, other, untrusted], loading: false, error: null } } })
}

it('额度重置后可以立即运行对应任务，仍要求手动恢复的任务保持禁用', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  seedProjects()
  const now = Date.now()
  const base: ScheduleSummary = {
    id: 'codex', cwd: '/work', name: 'Codex 任务', prompt: 'Review changes', agent: 'codex',
    cadence: { frequency: 'daily', time: '09:00', timeZone: 'UTC' },
    enabled: false, nextRunAt: null, rateLimitedUntil: now + 1_000, requiresManualResume: false,
  }
  call.mockResolvedValue([
    base,
    { ...base, id: 'claude', name: 'Claude 任务', agent: 'claude', rateLimitedUntil: now + 2_000 },
    { ...base, id: 'pi', name: 'pi 任务', agent: 'pi', rateLimitedUntil: null, requiresManualResume: true },
  ])

  const host = document.createElement('div')
  const root = createRoot(host)
  const runButtons = () => [...host.querySelectorAll('article')].map((article) =>
    [...article.querySelectorAll('button')].find((button) => button.textContent === '立即运行')?.disabled)
  try {
    await act(async () => { root.render(<TooltipProvider><SchedulePanel targetId="local" cwd="/work" /></TooltipProvider>) })
    expect(runButtons()).toEqual([true, true, true])
    expect(host.textContent).toContain('额度预计于')

    await act(() => vi.advanceTimersByTimeAsync(1_000))
    expect(runButtons()).toEqual([false, true, true])

    await act(() => vi.advanceTimersByTimeAsync(1_000))
    expect(runButtons()).toEqual([false, false, true])
    expect(host.textContent).not.toContain('额度预计于')
    expect(call).toHaveBeenCalledTimes(1)
  } finally {
    await act(() => root.unmount())
    call.mockReset()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('新任务默认使用当前受信任项目，换项目后只允许选择该项目的对话', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => {} })
  seedProjects()
  const oldCodex = useCodex.getState()
  const refreshThreads = vi.fn(async () => {})
  const list = (cwd: string, title: string) => ({ targetId: 'local', cwd, loading: false, error: null, threads: [
    { id: cwd, cwd, title, preview: '', agent: 'codex' as const, updatedAt: 0 },
  ] })
  useCodex.setState({ refreshThreads, threadLists: {
    [threadListKey({ targetId: 'local', cwd: '/work' })]: list('/work', '工作对话'),
    [threadListKey({ targetId: 'local', cwd: '/other' })]: list('/other', '目标对话'),
  } })
  call.mockResolvedValue([])
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const dialog = () => document.querySelector('[role="dialog"]')!
  const trigger = (label: string) => dialog().querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
  const open = (label: string) => act(() => trigger(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
  const option = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    .find((element) => element.textContent?.includes(label))
  const choose = (label: string) => act(() => option(label)!.click())
  const enter = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  try {
    await act(async () => { root.render(<TooltipProvider><SchedulePanel targetId="local" cwd="/work" /></TooltipProvider>) })
    const add = [...host.querySelectorAll('button')].find((button) => button.textContent === '新建任务')!
    await act(() => add.click())
    expect(trigger('项目').textContent).toContain('当前项目')
    expect(trigger('对话方式').textContent).toContain('每次新建对话')
    await open('对话方式')
    await choose('继续已有对话')
    await open('选择对话')
    await choose('工作对话')

    await open('项目')
    expect(option('未信任项目')).toBeUndefined()
    await choose('另一个项目')
    expect(refreshThreads).toHaveBeenLastCalledWith({ targetId: 'local', cwd: '/other' })
    expect(trigger('选择对话').textContent).toContain('选择当前项目的对话')
    await open('选择对话')
    expect(option('工作对话')).toBeUndefined()
    await choose('目标对话')
    await enter(dialog().querySelector('input[maxlength="120"]')!, '例行检查')
    await enter(dialog().querySelector('textarea')!, '检查进展')
    const save = dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(save.disabled).toBe(false)
    await act(async () => { save.click() })
    expect(call).toHaveBeenCalledWith('server.req', expect.objectContaining({
      targetId: 'local', method: 'schedule.upsert', params: expect.objectContaining({ cwd: '/other', threadId: '/other' }),
    }))
  } finally {
    await act(() => root.unmount())
    host.remove()
    if (scrollIntoView) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoView)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    useCodex.setState(oldCodex)
    call.mockReset()
    vi.unstubAllGlobals()
  }
})
