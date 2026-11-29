// @vitest-environment jsdom
import type { ScheduleSummary } from '@qn/protocol'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { SchedulePanel } from './SchedulePanel'

const call = vi.hoisted(() => vi.fn())
vi.mock('../../lib/backend', () => ({ call, BackendCallError: Error }))
vi.mock('../workspace/serverCall', () => ({ onServerEvt: () => () => {} }))

it('额度重置后可以立即运行对应任务，仍要求手动恢复的任务保持禁用', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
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
    await act(() => root.render(<TooltipProvider><SchedulePanel targetId="local" cwd="/work" /></TooltipProvider>))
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
