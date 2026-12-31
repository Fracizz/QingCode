// @vitest-environment jsdom
import type { ScheduleSummary } from '@qn/protocol'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { CodexRpc } from '@qn/codex-client'
import { TooltipProvider } from '../../components/primitives'
import { sessionKey } from '../../lib/agents'
import { BackendCodexTransport } from '../../lib/codexTransport'
import { useCodex } from '../../store/codex'
import { threadListKey } from '../../store/codexState'
import { useProjects } from '../../store/projects'
import { useSkills } from '../../store/skills'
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
    article.querySelector<HTMLButtonElement>('button[aria-label="立即运行"]')?.disabled)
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

it('新任务按项目选择已有对话，明确提示保存缺项和失败原因', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => {} })
  seedProjects()
  const oldCodex = useCodex.getState()
  const oldSkills = useSkills.getState()
  const key = sessionKey('local', 'codex')
  const transport = new BackendCodexTransport('local', 'codex', { onRecv: () => () => {}, send: async () => {} })
  const rpc = new CodexRpc(transport)
  const skill = { name: 'data-backfill', path: '/other/.agents/skills/data-backfill/SKILL.md' }
  const request = vi.spyOn(rpc, 'request').mockImplementation(async (method) => ({
    data: method === 'skills/list' ? [{ cwd: '/other', skills: [skill] }] : [],
  }))
  const refreshThreads = vi.fn(async () => {})
  const list = (cwd: string, title: string) => ({ targetId: 'local', cwd, loading: false, error: null, threads: [
    { id: cwd, cwd, title, preview: '', agent: 'codex' as const, updatedAt: 0 },
  ] })
  useCodex.setState({ ensureOpen: vi.fn(async () => true), sessions: { [key]: {
    key, targetId: 'local', agent: 'codex', rpc, transport, state: { threads: {} },
    threadsAwaitingResume: new Set(), opened: true, openedConfig: null,
    opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
  } }, refreshThreads, threadLists: {
    [threadListKey({ targetId: 'local', cwd: '/work' })]: list('/work', '工作对话'),
    [threadListKey({ targetId: 'local', cwd: '/other' })]: list('/other', '目标对话'),
  } })
  let rejectSave = true
  call.mockImplementation(async (_, { method }) => {
    if (method === 'schedule.upsert' && rejectSave) throw new Error('定时任务保存失败')
    return []
  })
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
    const projectSearch = document.querySelector<HTMLInputElement>('input[aria-label="搜索项目名称或路径"]')!
    await enter(projectSearch, '/othr')
    expect(option('当前项目')).toBeUndefined()
    await enter(projectSearch, '不存在')
    expect(document.body.textContent).toContain('没有匹配的项目')
    await enter(projectSearch, '另项 本机')
    await choose('另一个项目')
    expect(refreshThreads).toHaveBeenLastCalledWith({ targetId: 'local', cwd: '/other' })
    expect(trigger('选择对话').textContent).toContain('选择当前项目的对话')
    await open('选择对话')
    expect(option('工作对话')).toBeUndefined()
    await choose('目标对话')
    const save = dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!
    const feedback = dialog().querySelector('[role="status"]')!
    expect(feedback.closest('form')).toBeNull()
    expect(save.disabled).toBe(true)
    expect(feedback.textContent).toContain('请填写任务名称。')
    await enter(dialog().querySelector('input[maxlength="120"]')!, '例行检查')
    const prompt = dialog().querySelector('textarea')!
    expect(save.disabled).toBe(true)
    expect(feedback.textContent).toContain('请填写每次运行时要发送的提示词。')
    await enter(prompt, '   ')
    expect(save.disabled).toBe(true)
    const press = (key: string) => act(() => {
      prompt.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
    const skillOption = () => option('/data-backfill')
    await act(() => prompt.focus())
    await enter(prompt, '检查进展 /data')
    expect(request).toHaveBeenCalledWith('skills/list', { cwds: ['/other'], forceReload: true })
    expect(skillOption()).toBeDefined()
    expect(document.activeElement).toBe(prompt)
    await press('Escape')
    expect(skillOption()).toBeUndefined()
    expect(dialog()).not.toBeNull()
    await enter(prompt, '检查进展 /data-')
    await press('Enter')
    expect(prompt.value).toBe('检查进展 /data-backfill ')
    expect(prompt.selectionStart).toBe(prompt.value.length)
    expect(skillOption()).toBeUndefined()
    await enter(prompt, '/data')
    await act(() => skillOption()!.click())
    expect(prompt.value).toBe('/data-backfill ')
    await enter(prompt, '/data-backfill 检查进展')
    const time = dialog().querySelector<HTMLInputElement>('input[placeholder="HH:MM"]')!
    expect(time.value).toBe('09:00')
    await enter(time, '24:00')
    expect(save.disabled).toBe(true)
    expect(feedback.textContent).toContain('HH:MM')
    await enter(time, '23:00')

    await open('时区')
    const zoneSearch = document.querySelector<HTMLInputElement>('input[aria-label="搜索时区"]')!
    expect(document.querySelector('[role="option"]')?.textContent).toContain('系统时区')
    await enter(zoneSearch, 'UTC+9')
    expect(option('Asia/Tokyo')).toBeDefined()
    expect(option('Asia/Singapore')).toBeUndefined()
    await enter(zoneSearch, 'tokyo')
    await choose('Asia/Tokyo')
    expect(trigger('时区').textContent).toBe('Asia/Tokyo')
    // Radix 关闭时区列表后异步归还焦点。提前打开时间浮层会被这次焦点切换关掉。
    await act(() => vi.waitFor(() => expect(document.activeElement).toBe(trigger('时区'))))

    const timePicker = trigger('选择运行时间')
    await act(() => timePicker.click())
    expect(timePicker.getAttribute('aria-expanded')).toBe('true')
    const picker = document.getElementById(timePicker.getAttribute('aria-controls')!)!
    const minuteOptions = [...picker.querySelectorAll('[role="radiogroup"]')]
      .find((group) => document.getElementById(group.getAttribute('aria-labelledby')!)?.textContent === '分钟')!
    expect(minuteOptions.querySelector('[aria-checked="true"]')?.textContent).toBe('00')
    const minute = [...minuteOptions.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
      .find((option) => option.textContent === '59')!
    await act(() => minute.click())
    expect(time.value).toBe('23:59')
    await act(() => timePicker.click())
    expect(save.disabled).toBe(false)
    expect(feedback.textContent).toBe('')
    await act(async () => { save.click() })
    expect(call).toHaveBeenCalledWith('server.req', expect.objectContaining({
      targetId: 'local', method: 'schedule.upsert',
      params: expect.objectContaining({
        cwd: '/other', threadId: '/other', prompt: '/data-backfill 检查进展', skills: [skill], enabled: false,
        cadence: expect.objectContaining({ time: '23:59' }),
      }),
    }))
    expect(feedback.textContent).toContain('定时任务保存失败')
    expect(prompt.value).toBe('/data-backfill 检查进展')
    expect(save.disabled).toBe(false)
    rejectSave = false
    await enter(prompt, '检查进展')
    await act(async () => { save.click() })
    expect(call.mock.calls.findLast(([, args]) => args.method === 'schedule.upsert')?.[1].params)
      .toMatchObject({ prompt: '检查进展', skills: [] })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    if (scrollIntoView) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoView)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    useCodex.setState(oldCodex)
    useSkills.setState(oldSkills)
    rpc.dispose()
    transport.dispose()
    call.mockReset()
    vi.unstubAllGlobals()
  }
})
