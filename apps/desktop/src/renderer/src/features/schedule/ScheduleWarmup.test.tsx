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

it('按任务类型收起无关设置，只有 Codex 预热任务能在重置卡过期前自动使用且需要再次确认', async () => {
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
    const kindButton = (label: string) => [...dialog().querySelectorAll<HTMLButtonElement>('[aria-label="任务类型"] button')]
      .find((item) => item.textContent === label)!
    const enterPrompt = () => act(() => {
      const input = dialog().querySelector('textarea')!
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, '检查进展')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(kindButton('发送提示词').getAttribute('aria-pressed')).toBe('true')
    expect(dialog().querySelector('textarea')).not.toBeNull()

    // pi 没有额度窗口：切到预热时换成支持的 Agent，列表里也不再出现 pi。
    await choose('Agent', 'Pi')
    expect(checkbox('重置卡过期前自动使用')).toBeUndefined()
    await act(() => kindButton('额度预热').click())
    expect(trigger('Agent')!.textContent).toContain('Codex')
    await act(() => trigger('Agent')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    const agentOptions = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    expect(agentOptions.some((item) => item.textContent?.includes('Pi'))).toBe(false)
    await act(() => agentOptions.find((item) => item.textContent?.includes('Codex'))!.click())
    // 预热不需要提示词、模型与权限档位，这些设置整块收起。
    expect(dialog().querySelector('textarea')).toBeNull()
    expect(trigger('模型')).toBeNull()
    expect(trigger('权限')).toBeNull()
    expect(trigger('对话方式')).toBeNull()
    expect(dialog().textContent).toContain('只发一句最短的提示词')

    let save = dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(save.disabled).toBe(false)
    await act(async () => { save.click() })
    expect(onSave).toHaveBeenLastCalledWith(project, expect.objectContaining({
      kind: 'warmup', prompt: SCHEDULE_WARMUP_PROMPT, threadId: null, skills: [], model: null, effort: null,
    }))
    expect(onSave).toHaveBeenLastCalledWith(project, expect.not.objectContaining({ redeemExpiringResetCredit: true }))

    await act(async () => root.render(<TooltipProvider>
      <ScheduleEditor key="warmup" projects={[project]} initialProject={project} task={task({ kind: 'warmup' })} onClose={() => {}} onSave={onSave} />
    </TooltipProvider>))
    await act(() => checkbox('重置卡过期前自动使用')!.click())
    save = dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(save.disabled).toBe(true)
    expect(dialog().querySelector('[role="status"]')!.textContent).toContain('请确认在重置卡过期前自动使用')
    await act(() => checkbox('动用我账号里的重置卡')!.click())
    expect(save.disabled).toBe(false)
    await act(async () => { save.click() })
    expect(onSave).toHaveBeenLastCalledWith(project, expect.objectContaining({
      kind: 'warmup', redeemExpiringResetCredit: true, resetCreditAcknowledged: true,
    }))

    await act(async () => root.render(<TooltipProvider>
      <ScheduleEditor key="prompt" projects={[project]} initialProject={project} task={task()} onClose={() => {}} onSave={onSave} />
    </TooltipProvider>))
    await enterPrompt()
    expect(dialog().textContent).not.toContain('重置卡')
    save = dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(save.disabled).toBe(false)

    await act(async () => { save.click() })
    expect(onSave).toHaveBeenLastCalledWith(project, expect.objectContaining({
      kind: 'prompt', prompt: '检查进展',
    }))
  } finally {
    await act(() => root.unmount())
    host.remove()
    if (scrollIntoView) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoView)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  }
})

it('卡片标出预热类型与读到的窗口，以及过期前自动用卡', async () => {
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
        tasks={[task({ kind: 'warmup', lastRun: warmupRun }), task({
          id: 'b', kind: 'warmup', redeemExpiringResetCredit: true, resetCreditExpiresAt: Date.parse('2026-12-20T06:00:00Z'),
        })]} /></TooltipProvider>)
    })
    const [card, redeemCard] = [...host.querySelectorAll('article')] as [HTMLElement, HTMLElement]
    expect(card.textContent).toContain('额度预热')
    expect(card.textContent).not.toContain('重置卡')
    expect(redeemCard.textContent).toContain('重置卡过期前自动使用 · 最近一张将于')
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
