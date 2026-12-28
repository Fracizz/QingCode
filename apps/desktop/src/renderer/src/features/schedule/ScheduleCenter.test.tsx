// @vitest-environment jsdom
import type { ScheduleRun, ScheduleSummary } from '@qn/protocol'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { ScheduleCenter } from './ScheduleCenter'
import { useScheduleSeen } from './scheduleSeen'
import { useSchedules } from './scheduleStore'

const call = vi.hoisted(() => vi.fn())
vi.mock('../../lib/backend', () => ({ call, BackendCallError: Error }))
vi.mock('../workspace/serverCall', () => ({ onServerEvt: () => () => {} }))

const failed: ScheduleRun = { id: 'r', agent: 'codex', scheduledAt: 1, startedAt: 1, finishedAt: 2, status: 'failed' }
const task = (id: string, cwd: string, patch: Partial<ScheduleSummary> = {}): ScheduleSummary => ({
  id, cwd, name: id, prompt: 'p', agent: 'codex', cadence: { frequency: 'daily', time: '09:00', timeZone: 'UTC' },
  enabled: true, nextRunAt: null, rateLimitedUntil: null, requiresManualResume: false, ...patch,
})

const filter = (host: Element, label: string) => [...host.querySelectorAll<HTMLButtonElement>('[aria-label="状态"] button')]
  .find((element) => element.textContent?.startsWith(label))!

it('按目标列出全部项目的任务，需处理的排在前面，并标出项目已移除的遗留任务', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  useTargets.setState({
    targets: [{ id: 'local', kind: 'local', name: '本机' }, { id: 'ssh', kind: 'ssh', name: '服务器' } as never],
    states: { local: { id: 'local', state: 'ready' }, ssh: { id: 'ssh', state: 'idle' } },
  })
  useProjects.setState({ byTarget: { local: { projects: [
    { id: 'a', targetId: 'local', path: '/a', name: '项目甲', trusted: true, lastOpenedAt: 0 },
    { id: 'b', targetId: 'local', path: '/b', name: '项目乙', trusted: true, lastOpenedAt: 0 },
  ], loading: false, error: null } } })
  useSchedules.setState({ byTarget: { local: { loading: false, error: null, tasks: [
    task('日报', '/a'), task('周报', '/b', { lastRun: failed }), task('遗留', '/gone', { enabled: false }),
  ] } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(async () => { root.render(<TooltipProvider><ScheduleCenter /></TooltipProvider>) })
    const cards = [...host.querySelectorAll('article')]
    expect(cards.map((card) => card.querySelector('h3')?.textContent)).toEqual(['周报', '日报', '遗留'])
    expect(cards[0]!.dataset.attention).toBe('true')
    expect(cards[0]!.textContent).toContain('项目乙')
    expect(cards[2]!.textContent).toContain('项目已移除')
    // 遗留任务仍可删除，但无法启用或编辑。
    const button = (card: Element, label: string) => card.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
    expect(button(cards[2]!, '启用').disabled).toBe(true)
    await act(async () => { button(cards[2]!, '更多操作').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    const item = (label: string) => [...document.querySelectorAll('[role="menuitem"]')].find((element) => element.textContent === label)!
    expect(item('删除').hasAttribute('data-disabled')).toBe(false)
    expect(item('编辑').hasAttribute('data-disabled')).toBe(true)
    await act(async () => { item('删除').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(host.textContent).toContain('以下目标未连接，连接后显示其定时任务：服务器')
    expect(call).not.toHaveBeenCalled()
    // 状态筛选带数量，点一下即切换。
    expect(filter(host, '全部').textContent).toBe('全部3')
    expect(filter(host, '需要处理').textContent).toBe('需要处理1')
    await act(async () => { filter(host, '需要处理').click() })
    expect([...host.querySelectorAll('article h3')].map((title) => title.textContent)).toEqual(['周报'])
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSchedules.setState({ byTarget: {} })
    vi.unstubAllGlobals()
  }
})

it('已暂停的预热失败可单独标记为已处理，保留失败记录，再次失败重新提醒', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  useTargets.setState({
    targets: [{ id: 'local', kind: 'local', name: 'WinDev' }],
    states: { local: { id: 'local', state: 'ready' } },
  })
  useProjects.setState({ byTarget: { local: { projects: [
    { id: 'w', targetId: 'local', path: '/work', name: 'work', trusted: true, lastOpenedAt: 0 },
  ], loading: false, error: null } } })
  const warmup = task('预热', '/work', {
    agent: 'claude', kind: 'warmup', enabled: false, lastRun: { ...failed, agent: 'claude' },
  })
  const update = (summary: ScheduleSummary) => useSchedules.setState({
    byTarget: { local: { loading: false, error: null, tasks: [summary] } },
  })
  update(warmup)
  useScheduleSeen.getState().markSeen('local', [warmup], [warmup])
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const openMenu = () => act(async () => {
    host.querySelector('button[aria-label="更多操作"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  })
  const mark = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === '标记为已处理')
  try {
    await act(async () => { root.render(<TooltipProvider><ScheduleCenter /></TooltipProvider>) })
    await act(async () => { filter(host, '需要处理').click() })
    expect(filter(host, '需要处理').textContent).toBe('需要处理1')
    await openMenu()
    await act(async () => { mark()!.click() })
    expect(filter(host, '需要处理').textContent).toBe('需要处理0')
    expect(host.querySelector('article')).toBeNull()
    expect(filter(host, '已暂停').textContent).toBe('已暂停1')
    await act(async () => { filter(host, '已暂停').click() })
    expect(host.querySelector('article')?.textContent).toContain('运行失败 · 已处理')
    expect(host.querySelector('article')?.dataset.attention).toBeUndefined()
    expect(useSchedules.getState().byTarget.local?.tasks?.[0]?.lastRun).toEqual({ ...failed, agent: 'claude' })
    expect(call).not.toHaveBeenCalled()
    await openMenu()
    expect(mark()).toBeUndefined()
    await act(async () => {
      document.querySelector('[role="menuitem"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await act(async () => { update({ ...warmup, lastRun: { ...warmup.lastRun!, id: 'next' } }) })
    expect(filter(host, '需要处理').textContent).toBe('需要处理1')
    expect(host.querySelector('article')?.dataset.attention).toBe('true')
    expect(host.querySelector('article')?.textContent).not.toContain('已处理')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSchedules.setState({ byTarget: {} })
    useScheduleSeen.setState({ runs: {}, handled: {} })
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})
