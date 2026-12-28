// @vitest-environment jsdom
import type { ScheduleSummary } from '@qn/protocol'
import { act, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { attentionCount, matchesStatus } from './scheduleApi'
import { useMarkSchedulesSeen, useScheduleSeen } from './scheduleSeen'

vi.mock('../../lib/backend', () => ({ call: vi.fn(), BackendCallError: Error }))

const failed = (id: string, runId: string) => ({
  id, requiresManualResume: false, lastRun: { id: runId, status: 'failed' },
}) as ScheduleSummary

afterEach(() => {
  useScheduleSeen.setState({ runs: {}, handled: {} })
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('按目标和运行保存处理标记，同时消除角标，保留同目标其他项目的标记', () => {
  const { markHandled } = useScheduleSeen.getState()
  const a = failed('a', 'a1')
  const b = failed('b', 'b1')
  markHandled('local', a, [a, b])
  markHandled('local', b, [a, b])
  const { runs, handled } = useScheduleSeen.getState()
  expect(handled).toEqual({ local: ['a1', 'b1'] })
  expect(JSON.parse(localStorage.getItem('qn:schedule-handled-runs')!)).toEqual(handled)
  expect(attentionCount({ local: { tasks: [a, b] } }, runs)).toBe(0)
  expect(matchesStatus(a, 'attention', handled.local)).toBe(false)
  expect(matchesStatus(a, 'attention', handled.ssh)).toBe(true)
  const next = failed('a', 'a2')
  markHandled('local', next, [next, b])
  expect(useScheduleSeen.getState().handled).toEqual({ local: ['b1', 'a2'] })
})

it('等待审批或需手动恢复额度时不能标记为已处理', () => {
  const a = failed('a', 'a1')
  const waiting = { ...a, activeRun: { ...a.lastRun!, status: 'waiting' as const } }
  const limited = { ...a, lastRun: { ...a.lastRun!, status: 'rateLimited' as const }, requiresManualResume: true }
  for (const task of [waiting, limited]) {
    useScheduleSeen.getState().markHandled('local', task, [task])
    expect(matchesStatus(task, 'attention', ['a1'])).toBe(true)
  }
  expect(useScheduleSeen.getState().handled).toEqual({})
})

it('记录已查看的失败并持久化，清掉被新运行取代的记录', () => {
  const { markSeen } = useScheduleSeen.getState()
  const a = failed('a', 'a1')
  const b = failed('b', 'b1')
  markSeen('local', [a], [a, b])
  expect(useScheduleSeen.getState().runs).toEqual({ local: ['a1'] })
  markSeen('local', [b], [failed('a', 'a2'), b])
  expect(useScheduleSeen.getState().runs).toEqual({ local: ['b1'] })
  expect(JSON.parse(localStorage.getItem('qn:schedule-seen-runs')!)).toEqual({ local: ['b1'] })
})

it('列表可见且窗口在前台时才标记为已查看', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let notify!: (visible: boolean) => void
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      notify = (isIntersecting) => callback([{ isIntersecting }])
    }
    observe() {}
    disconnect() {}
  })
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
  const tasks = [failed('a', 'a1')]
  function List() {
    const ref = useRef<HTMLDivElement>(null)
    useMarkSchedulesSeen(ref, 'local', tasks, tasks)
    return <div ref={ref} />
  }
  const root = createRoot(document.createElement('div'))
  await act(async () => { root.render(<List />) })
  try {
    notify(false)
    focus.mockReturnValue(true)
    window.dispatchEvent(new Event('focus'))
    expect(useScheduleSeen.getState().runs).toEqual({})
    focus.mockReturnValue(false)
    notify(true)
    expect(useScheduleSeen.getState().runs).toEqual({})
    focus.mockReturnValue(true)
    window.dispatchEvent(new Event('focus'))
    expect(useScheduleSeen.getState().runs).toEqual({ local: ['a1'] })
  } finally {
    await act(() => root.unmount())
  }
})
