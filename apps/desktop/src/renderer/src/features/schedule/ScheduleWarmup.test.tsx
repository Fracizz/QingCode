// @vitest-environment jsdom
import { SCHEDULE_WARMUP_PROMPT, type ScheduleRun, type ScheduleSummary } from '@qn/protocol'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { ScheduleEditor } from './ScheduleEditor'
import { ScheduleTaskList } from './ScheduleTaskList'

const call = vi.hoisted(() => vi.fn())
vi.mock('../../lib/backend', () => ({ call, BackendCallError: Error }))
vi.mock('../workspace/serverCall', () => ({ onServerEvt: () => () => {} }))

const project = { id: 'a', targetId: 'local', path: '/a', name: '项目甲', trusted: true, lastOpenedAt: 0, targetName: '本机' }
const task = (patch: Partial<ScheduleSummary> = {}): ScheduleSummary => ({
  id: 'a', cwd: '/a', name: '日报', prompt: 'p', agent: 'codex', cadence: { frequency: 'daily', time: '09:00', timeZone: 'UTC' },
  enabled: true, nextRunAt: null, rateLimitedUntil: null, requiresManualResume: false, ...patch,
})

afterEach(() => {
  call.mockReset()
  vi.unstubAllGlobals()
})

it('选择额度预热后只保留最小设置，自动使用重置卡需要再次确认', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => {} })
  useTargets.setState({ targets: [{ id: 'local', kind: 'local', name: '本机' }], states: { local: { id: 'local', state: 'ready' } } })
  useProjects.setState({ byTarget: { local: { projects: [project], loading: false, error: null } } })
  call.mockResolvedValue([])
  const onSave = vi.fn(async () => {})
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const dialog = () => document.querySelector('[role="dialog"]')!
  const trigger = (label: string) => dialog().querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  const choose = async (label: string, option: string) => {
    await act(() => trigger(label)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    await act(() => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((item) => item.textContent?.includes(option))!.click())
  }
  const checkbox = (text: string) => [...dialog().querySelectorAll<HTMLElement>('[role="checkbox"]')]
    .find((item) => item.parentElement?.textContent?.includes(text) || item.closest('label')?.textContent?.includes(text))
  try {
    await act(async () => {
      root.render(<TooltipProvider>
        <ScheduleEditor projects={[project]} initialProject={project} onClose={() => {}} onSave={onSave} />
      </TooltipProvider>)
    })
    await act(() => {
      const input = dialog().querySelector<HTMLInputElement>('input[maxlength="120"]')!
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, '每天预热')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(trigger('任务类型')!.textContent).toContain('发送提示词')
    expect(dialog().querySelector('textarea')).not.toBeNull()

    await choose('任务类型', '额度预热')
    // 预热不需要提示词、模型与权限档位，这些设置整块收起。
    expect(dialog().querySelector('textarea')).toBeNull()
    expect(trigger('模型')).toBeNull()
    expect(trigger('权限')).toBeNull()
    expect(trigger('对话方式')).toBeNull()
    expect(dialog().textContent).toContain('只发一句最短的提示词')

    const save = dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!
    const feedback = dialog().querySelector('[role="status"]')!
    expect(save.disabled).toBe(false)
    await act(() => checkbox('自动使用一张 Codex 重置卡')!.click())
    expect(save.disabled).toBe(true)
    expect(feedback.textContent).toContain('请确认额度耗尽时自动使用重置卡')
    await act(() => checkbox('动用我账号里的重置卡')!.click())
    expect(save.disabled).toBe(false)

    await act(async () => { save.click() })
    expect(onSave).toHaveBeenCalledWith(project, expect.objectContaining({
      kind: 'warmup', prompt: SCHEDULE_WARMUP_PROMPT, threadId: null, skills: [], model: null, effort: null,
      autoRedeemResetCredit: true, resetCreditAcknowledged: true,
    }))
  } finally {
    await act(() => root.unmount())
    host.remove()
    if (scrollIntoView) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoView)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  }
})

it('预热任务的卡片标出类型、自动用卡与读到的窗口', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const warmupRun: ScheduleRun = {
    id: 'r', agent: 'codex', scheduledAt: 1, startedAt: 1, finishedAt: 2, status: 'succeeded', kind: 'warmup',
    warmup: {
      primary: { usedPercent: 3, resetsAt: 1_800_018_000, windowDurationMins: 300 },
      secondary: { usedPercent: 41, resetsAt: 1_800_500_000, windowDurationMins: 10_080 },
    },
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(<TooltipProvider><ScheduleTaskList targetId="local" busy={false} projectOf={() => project} onChanged={() => {}}
        tasks={[task({ kind: 'warmup', autoRedeemResetCredit: true, lastRun: warmupRun })]} /></TooltipProvider>)
    })
    const card = host.querySelector('article')!
    expect(card.textContent).toContain('额度预热')
    expect(card.textContent).toContain('额度耗尽时自动使用重置卡')
    expect(card.textContent).toContain('5 小时 剩余 97%')
    expect(card.textContent).toContain('每周 剩余 59%')
    // 预热固定用临时对话与默认档位，卡片不再重复这两项。
    expect(card.textContent).not.toContain('每次新建对话')
    expect(card.textContent).not.toContain('请求批准')
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})
