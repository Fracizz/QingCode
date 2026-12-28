// @vitest-environment jsdom
import type { ScheduleRun, ScheduleSummary } from '@qn/protocol'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { useModels } from '../../store/models'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { ScheduleTaskList } from './ScheduleTaskList'
import { ScheduleEditor } from './ScheduleEditor'
import { ChatSchedule, type ScheduleSendAction } from './ChatSchedule'
import { useCodex } from '../../store/codex'
import { threadListKey } from '../../store/codexState'

const call = vi.hoisted(() => vi.fn())
vi.mock('../../lib/backend', () => ({ call, BackendCallError: Error }))
vi.mock('../workspace/serverCall', () => ({ onServerEvt: () => () => {} }))

const model = {
  id: 'm', model: 'gpt-5-codex', displayName: 'GPT-5 Codex', description: '', hidden: false, isDefault: true,
  efforts: [{ value: 'medium', description: '' }, { value: 'high', description: '' }],
  defaultEffort: 'medium', serviceTiers: [],
}

const project = { id: 'a', targetId: 'local', path: '/a', name: '项目甲', trusted: true, lastOpenedAt: 0, targetName: '本机' }
const running: ScheduleRun = { id: 'r', agent: 'codex', scheduledAt: 1, startedAt: 1, finishedAt: null, status: 'running' }
const task = (patch: Partial<ScheduleSummary> = {}): ScheduleSummary => ({
  id: 'a', cwd: '/a', name: '日报', prompt: 'p', agent: 'codex', cadence: { frequency: 'daily', time: '09:00', timeZone: 'UTC' },
  enabled: true, nextRunAt: null, rateLimitedUntil: null, requiresManualResume: false, ...patch,
})

afterEach(() => {
  call.mockReset()
  vi.unstubAllGlobals()
})

it('运行中显示转圈图标，卡片标出权限档位，旧目标按默认档位显示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(<TooltipProvider><ScheduleTaskList targetId="local" busy projectOf={() => project} onChanged={() => {}}
        tasks={[
          task({ activeRun: running }),
          task({ id: 'b', name: '巡检', access: 'fullAccess' }),
          task({ id: 'c', name: '计划', agent: 'claude' }),
          task({ id: 'd', name: '同步', agent: 'pi' }),
        ]} /></TooltipProvider>)
    })
    const cards = [...host.querySelectorAll('article')]
    const spinning = (card: Element) => [...card.querySelectorAll('svg')]
      .some((icon) => icon.getAttribute('class')?.includes('animate-[spin'))
    expect(spinning(cards[0]!)).toBe(true)
    expect(cards[0]!.textContent).toContain('请求批准')
    expect(spinning(cards[1]!)).toBe(false)
    expect(cards[1]!.textContent).toContain('完全访问')
    // Claude 的旧任务没有档位字段，按其默认的计划模式显示。
    expect(cards[2]!.textContent).toContain('计划模式')
    // pi 没有权限档位，不能显示成「请求批准」。
    expect(cards[3]!.textContent).not.toContain('请求批准')
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})

it('完全访问需要勾选确认后才能保存，保存时带上档位、模型与推理强度', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => {} })
  useTargets.setState({ targets: [{ id: 'local', kind: 'local', name: '本机' }], states: { local: { id: 'local', state: 'ready' } } })
  useProjects.setState({ byTarget: { local: { projects: [project], loading: false, error: null } } })
  useModels.setState({ lists: { 'codex:local': { models: [model], loading: false, error: null } } })
  call.mockResolvedValue([])
  const onSave = vi.fn(async () => {})
  const skill = { name: 'review', path: '/skills/review/SKILL.md' }
  const previousTask = task({ prompt: '$review 检查进展 $PATH', skills: [skill] })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const dialog = () => document.querySelector('[role="dialog"]')!
  const trigger = (label: string) => dialog().querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
  const choose = async (label: string, option: string) => {
    await act(() => trigger(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    await act(() => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((item) => item.textContent?.includes(option))!.click())
  }
  const enter = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  try {
    await act(async () => {
      root.render(<TooltipProvider>
        <ScheduleEditor task={previousTask} projects={[project]} initialProject={project} onClose={() => {}} onSave={onSave} />
      </TooltipProvider>)
    })
    expect(trigger('权限').textContent).toContain('请求批准')
    // 权限档位带图标，和输入区的访问模式按钮一致。
    expect(trigger('权限').querySelector('svg.lucide-shield')).not.toBe(null)
    // 模型来自目标上已缓存的 model/list；没选模型时推理强度不可选。
    expect(trigger('推理强度').disabled).toBe(true)
    await choose('模型', 'GPT-5 Codex')
    // 档位说明走本地化文案，不再把服务端英文原样显示。
    await act(() => trigger('推理强度').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    expect([...document.querySelectorAll('[role="option"]')]
      .find((item) => item.textContent?.startsWith('高'))?.textContent).toContain('推理更深入')
    await act(() => document.querySelector<HTMLElement>('[role="option"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    await choose('推理强度', '高')
    await enter(dialog().querySelector('input[maxlength="120"]')!, '巡检')
    expect(dialog().querySelector('textarea')!.value).toBe('/review 检查进展 $PATH')
    const save = dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!
    const feedback = dialog().querySelector('[role="status"]')!
    expect(save.disabled).toBe(false)

    await choose('权限', '完全访问')
    expect(save.disabled).toBe(true)
    expect(feedback.textContent).toContain('请确认定时任务使用完全访问')
    await act(() => dialog().querySelector<HTMLElement>('[role="checkbox"]')!.click())
    expect(save.disabled).toBe(false)
    await act(async () => { save.click() })
    expect(onSave).toHaveBeenCalledWith(project, expect.objectContaining({
      access: 'fullAccess', fullAccessAcknowledged: true, model: 'gpt-5-codex', effort: 'high',
      prompt: '/review 检查进展 $PATH', skills: [skill],
    }))
  } finally {
    await act(() => root.unmount())
    host.remove()
    if (scrollIntoView) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoView)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  }
})

it.each(['已取消', '已完成', '待发送'])('%s的定时发送只在查看待发送任务时沿用原文和时间', async (state) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const enabled = state === '待发送'
  const existing = task({
    chatSend: true, threadId: 'thread', prompt: '上次的任务', enabled,
    cadence: { frequency: 'once', date: '2026-01-01', time: '00:00', timeZone: 'UTC' },
    lastRun: state === '已完成' ? { ...running, status: 'succeeded', scheduledAt: Date.UTC(2026, 0, 1) } : undefined,
  })
  call.mockImplementation(async (_, params) => {
    if (params?.method === 'schedule.capabilities') return { once: true }
    if (params?.method === 'schedule.list') return [existing]
    if (params?.method === 'schedule.continuation.get') return null
    return []
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    let action: ScheduleSendAction | undefined
    const onActionChange = (value: ScheduleSendAction | undefined) => { action = value }
    const render = (draft: string) => act(async () => root.render(<TooltipProvider>
      <ChatSchedule onActionChange={onActionChange} targetId="local" agent="codex" threadId="thread" draft={draft} project={project} contentWidthClassName="max-w-4xl" />
    </TooltipProvider>))
    await render('')
    if (enabled) {
      expect(host.textContent).toContain('查看定时发送')
      expect(host.textContent).toContain('取消定时发送')
    } else {
      expect(host.childElementCount).toBe(0)
    }
    await render('全新的草稿')
    if (enabled) {
      expect(action).toBeUndefined()
      await act(async () => host.querySelector('button')!.click())
    } else {
      expect(host.childElementCount).toBe(0)
      await act(async () => action!.open())
    }
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.querySelector('textarea')!.value).toBe(enabled ? '上次的任务' : '全新的草稿')
    expect(dialog.querySelector<HTMLInputElement>('input[placeholder="HH:MM"]')!.value).toBe(enabled ? '00:00' : '')
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})

it('任务列表迟到时不闪出新建入口，清空草稿也不隐藏额度恢复操作', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const list = Promise.withResolvers<ScheduleSummary[]>()
  call.mockImplementation(async (_, params) => {
    if (params?.method === 'schedule.capabilities') return { once: true }
    if (params?.method === 'schedule.list') return list.promise
    if (params?.method === 'schedule.continuation.get') {
      return { status: 'available', turnId: 'turn', resetsAt: 123, sendAt: 123 }
    }
    return []
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  const onActionChange = vi.fn()
  const render = (draft: string) => act(async () => root.render(
    <ChatSchedule onActionChange={onActionChange} targetId="local" agent="claude" threadId="thread" draft={draft} project={project} contentWidthClassName="max-w-4xl" />
  ))
  try {
    await render('新消息')
    expect(host.textContent).not.toContain('定时发送')
    expect(onActionChange).not.toHaveBeenCalled()
    await act(async () => { list.resolve([]) })
    expect(onActionChange).toHaveBeenLastCalledWith({ open: expect.any(Function) })
    expect(host.textContent).not.toContain('定时发送')
    await render('')
    expect(onActionChange).toHaveBeenLastCalledWith(undefined)
    expect(host.textContent).not.toContain('定时发送')
    expect(host.textContent).toContain('重置后继续')
  } finally {
    await act(() => root.unmount())
  }
})

it('按目标、Agent 和对话识别定时任务，过期后提供编辑而非直接启用', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const scope = { targetId: 'local', cwd: '/a' }
  const previous = useCodex.getState().threadLists
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const thread = { id: 'thread-1234', cwd: '/a', updatedAt: 123, preview: '' }
  useCodex.setState({ threadLists: { [threadListKey(scope)]: {
    ...scope, loading: false, error: null, threads: [
      { ...thread, agent: 'pi', title: '其他对话' }, { ...thread, agent: 'codex', title: '检查本周变更' },
    ],
  } } })
  try {
    await act(async () => root.render(<TooltipProvider>
      <ScheduleTaskList targetId="local" busy={false} projectOf={() => project} onChanged={() => {}}
        tasks={[task({ chatSend: true, threadId: thread.id, name: '定时发送', enabled: false,
          cadence: { frequency: 'once', date: '2020-01-01', time: '12:00', timeZone: 'UTC' } })]} />
    </TooltipProvider>))
    expect(host.querySelector('h3')?.textContent).toBe('定时发送 · 检查本周变更 #1234')
    expect(host.querySelector('[aria-label="编辑定时任务"]')).not.toBeNull()
    expect(host.querySelector('[role="switch"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState({ threadLists: previous })
  }
})
