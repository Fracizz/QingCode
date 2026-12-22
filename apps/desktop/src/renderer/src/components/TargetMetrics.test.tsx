// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BackendCallError, call } from '../lib/backend'
import { TargetMetrics } from './TargetMetrics'

vi.mock('../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/backend')>(),
  call: vi.fn(),
}))

const request = vi.mocked(call)
const GiB = 1024 ** 3
const snapshot = { cpuThreads: 8, cpuUsage: 23.4, memoryUsed: 12.5 * GiB, memoryTotal: 32 * GiB }
const metrics = (targetId: string) => <TargetMetrics key={targetId} targetId={targetId} />
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  request.mockReset()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('刷新目标机指标，窗口隐藏时暂停并在恢复可见后立即刷新', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  request.mockResolvedValue(snapshot)
  await act(() => root.render(metrics('remote')))

  expect(request).toHaveBeenCalledExactlyOnceWith('server.req', { targetId: 'remote', method: 'system.metrics' })
  // 占用不高时只留图标，读数在悬停提示和读屏说明里。
  const button = host.querySelector('button')!
  expect(host.textContent).toBe('')
  expect(button.querySelector('svg')).toBeTruthy()
  expect(button.getAttribute('data-qn-tip')).toBe('CPU 占用率 23.4% · 8 个逻辑核心\n内存已用 12.5/32 GiB · 39.1%')
  expect(button.getAttribute('aria-description')).toBe(button.getAttribute('data-qn-tip'))

  request.mockResolvedValue({ ...snapshot, cpuUsage: 95 })
  // 默认每 5 秒采样一次。
  await act(() => vi.advanceTimersByTimeAsync(5_000))
  expect(host.textContent).toBe('CPU 95.0%')
  expect(host.querySelector('span.text-qn-danger')?.textContent).toBe('95.0%')

  hidden.mockReturnValue(true)
  document.dispatchEvent(new Event('visibilitychange'))
  await act(() => vi.advanceTimersByTimeAsync(10_000))
  expect(request).toHaveBeenCalledTimes(2)

  hidden.mockReturnValue(false)
  await act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(request).toHaveBeenCalledTimes(3)
})

it.each([
  { cpuUsage: 69.9, memory: 0.699, text: [], tone: null },
  { cpuUsage: 70, memory: 0.5, text: ['CPU 70.0%'], tone: '.text-qn-warn' },
  { cpuUsage: null, memory: 0.7, text: ['内存', '70.0%'], tone: '.text-qn-warn' },
  { cpuUsage: 10, memory: 0.9, text: ['内存', '90.0%'], tone: '.text-qn-danger' },
])('只显示达到 70% 的指标（CPU $cpuUsage，内存 $memory）', async ({ cpuUsage, memory, text, tone }) => {
  request.mockResolvedValue({ cpuThreads: 8, cpuUsage, memoryUsed: memory * 1000 * GiB, memoryTotal: 1000 * GiB })
  await act(() => root.render(metrics('remote')))
  if (!tone) expect(host.textContent).toBe('')
  for (const part of text) expect(host.textContent).toContain(part)
  expect(host.textContent!.includes('CPU')).toBe(text[0]?.startsWith('CPU') ?? false)
  expect(host.textContent!.includes('内存')).toBe(text[0] === '内存')
  if (tone) expect(host.querySelector(`span${tone}`)).toBeTruthy()
})

it('切换到较旧的目标机后丢弃前一台的响应并停止轮询', async () => {
  let resolvePrevious!: (value: typeof snapshot) => void
  const previous = new Promise<typeof snapshot>((resolve) => { resolvePrevious = resolve })
  request.mockReturnValueOnce(previous)
    .mockRejectedValue(new BackendCallError('method', '未知方法: system.metrics'))

  await act(() => root.render(metrics('remote')))
  await act(() => root.render(metrics('local')))
  await act(() => resolvePrevious(snapshot))
  await act(() => vi.advanceTimersByTimeAsync(10_000))

  expect(request).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenLastCalledWith('server.req', { targetId: 'local', method: 'system.metrics' })
  expect(host.textContent).toBe('')
  expect(host.querySelector('button')).toBeNull()
})
