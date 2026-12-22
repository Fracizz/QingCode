// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TurnProgress } from './MessageItem'
import { PlanPanel } from './PlanPanel'

let host: HTMLDivElement
let root: Root
const render = (node: ReactNode) => act(() => root.render(node))

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('运行状态显示当前命令和本轮用时，等待用户时只显示状态，读屏不播报命令和计时', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
  await render(<TurnProgress command="pnpm test" since={58_000} />)
  expect(host.querySelector('[role="status"]')?.textContent).toBe('正在运行')
  expect(host.textContent).toBe('正在运行pnpm test42s')
  // 命令可能很长，悬浮提示限制高度，超出时在提示内滚动。
  expect(host.querySelector('code')?.dataset.qnTipSize).toBe('compact')
  await act(() => { vi.advanceTimersByTime(3_000) })
  expect(host.textContent).toContain('45s')
  expect(host.querySelector('.tabular-nums')?.getAttribute('aria-hidden')).toBe('true')

  await render(<TurnProgress activity="pending" command="pnpm test" since={58_000} />)
  expect(host.textContent).toBe('等待审批…')
  await render(<TurnProgress command="pnpm test" stalled="已 5 分钟没有新进展" since={58_000} />)
  expect(host.textContent).toBe('已 5 分钟没有新进展45s')

  // 目标机时钟偏快，先不显示，追上后再计时。
  await render(<TurnProgress since={105_000} />)
  expect(host.textContent).toBe('正在处理…')
  await act(() => { vi.advanceTimersByTime(4_000) })
  expect(host.textContent).toBe('正在处理…2s')
})

it('任务清单按步骤分段着色，步骤很多时改为连续进度条', async () => {
  const plan = (total: number) => ({ turnId: 'turn', explanation: '', steps: Array.from({ length: total }, (_, index) => ({
    step: `第 ${index + 1} 步`, status: index < 3 ? 'completed' as const : index === 3 ? 'inProgress' as const : 'pending' as const,
  })) })
  const bar = () => [...host.querySelector('button > .w-20[aria-hidden]')!.children] as HTMLElement[]
  await render(<PlanPanel plan={plan(8)} running />)
  expect(host.querySelector('button')?.textContent).toBe('任务清单 3/8第 4 步')
  expect(bar().map((step) => /bg-\S+/.exec(step.className)?.[0])).toEqual([
    ...Array<string>(3).fill('bg-qn-ok'), 'bg-qn-accent', ...Array<string>(4).fill('bg-qn-fg/15')])

  await render(<PlanPanel plan={plan(16)} running />)
  expect(bar().map(({ style }) => style.width)).toEqual(['18.75%', '6.25%'])
})
