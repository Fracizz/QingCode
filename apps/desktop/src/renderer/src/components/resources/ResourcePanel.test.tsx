// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SystemProcessesResult } from '@qn/protocol'
import { BackendCallError, call } from '../../lib/backend'
import { useProjects } from '../../store/projects'
import { TooltipProvider } from '../primitives'
import { diskReadings } from './diskModel'
import { ResourcePanel } from './ResourcePanel'

vi.mock('../../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/backend')>(),
  call: vi.fn(),
}))

const request = vi.mocked(call)
const MiB = 1024 ** 2
const usage = (memory: number, cpu: number | null = 1.5) => ({ cpu, memory, processes: 2 })
const processes: SystemProcessesResult = {
  collectedAt: 0, memoryMetric: 'working-set', memoryUsed: 1800 * MiB, memoryTotal: 128 * 1024 * MiB, cpuUsage: 3, cpuThreads: 20, cpuFrequencyMhz: 3425,
  server: usage(60 * MiB),
  terminals: [{ termId: 't1', pid: 10, cwd: 'D:\\code\\app', usage: usage(72 * MiB) }],
  agents: [{ agent: 'claude', usage: usage(300 * MiB) }],
}
const terminal = { termId: 't1', cwd: 'D:\\code\\app', shell: 'pwsh.exe', args: [], pid: 10, backend: 'conpty', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 1 }
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
let previousProjects: ReturnType<typeof useProjects.getState>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  request.mockReset()
  previousProjects = useProjects.getState()
  useProjects.setState({ byTarget: { local: { projects: [
    { id: 'p', targetId: 'local', name: 'App', path: 'D:\\code\\app', lastOpenedAt: 0, trusted: true },
  ], loading: false, error: null } } })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useProjects.setState(previousProjects, true)
  vi.unstubAllGlobals()
})

function respond(overrides: Record<string, unknown> = {}) {
  request.mockImplementation(async (method, params) => {
    if (method === 'app.metrics') return { main: usage(150 * MiB), renderer: usage(400 * MiB), other: usage(100 * MiB) }
    const { method: serverMethod } = params as { method: string }
    if (serverMethod in overrides) {
      const value = overrides[serverMethod]
      if (value instanceof Error) throw value
      return value
    }
    if (serverMethod === 'system.processes') return processes
    if (serverMethod === 'term.list') return { terminals: [terminal] }
    if (serverMethod === 'term.close') return {}
    throw new Error(`unexpected ${serverMethod}`)
  })
}

it('本机目标显示三类汇总、项目分组和应用自身进程', async () => {
  respond()
  await act(() => root.render(<TooltipProvider><ResourcePanel targetId="local" local titleId="t" /></TooltipProvider>))
  const text = host.textContent ?? ''
  expect(host.querySelector('[aria-label="磁盘"]')).toBeNull()
  expect(text).toContain('1.8 GiB / 128 GiB')
  expect(text).toContain('CPU3% · 20 核 · 3.42 GHz')
  // QingCode = 目标服务 60 + 应用 650；智能体 = 对话 Claude 300；其他终端 = 72。
  expect(text).toContain('QingCode710 MiB')
  expect(text).toContain('智能体300 MiB')
  expect(text).toContain('其他终端72 MiB')
  expect(host.querySelector('[data-qn-tip="内存（工作集）"]')?.textContent).toBe('内存')
  expect(text).toContain('App')
  expect(text).toContain('pwsh.exe 1')
  expect(text).toContain('Claude 对话')
  expect(request).toHaveBeenCalledWith('app.metrics')
})

it('旧目标服务没有频率时只显示占用率和核心数', async () => {
  const { cpuFrequencyMhz: _, ...legacy } = processes
  respond({ 'system.processes': legacy })
  await act(() => root.render(<TooltipProvider><ResourcePanel targetId="ssh1" local={false} titleId="t" /></TooltipProvider>))
  expect(host.querySelector('section[aria-label="CPU"]')?.textContent).toBe('CPU3% · 20 核')
})

it('首次采样没有整机占用率时先用底栏的数值', async () => {
  respond({ 'system.processes': { ...processes, cpuUsage: null } })
  await act(() => root.render(<TooltipProvider><ResourcePanel targetId="ssh1" local={false} titleId="t" fallbackCpuUsage={2} /></TooltipProvider>))
  expect(host.querySelector('section[aria-label="CPU"]')?.textContent).toBe('CPU2% · 20 核 · 3.42 GHz')
})

it('结束终端需要行内二次确认', async () => {
  respond()
  await act(() => root.render(<TooltipProvider><ResourcePanel targetId="local" local titleId="t" /></TooltipProvider>))
  const end = host.querySelector<HTMLButtonElement>('button[aria-label="结束「pwsh.exe 1」"]')!
  await act(() => end.click())
  expect(request).not.toHaveBeenCalledWith('server.req', expect.objectContaining({ method: 'term.close' }))
  const confirm = [...host.querySelectorAll('button')].find((button) => button.textContent === '结束终端')!
  await act(() => confirm.click())
  expect(request).toHaveBeenCalledWith('server.req', { targetId: 'local', method: 'term.close', params: { termId: 't1' } })
})

it('远程目标不读应用进程；旧目标服务提示升级', async () => {
  respond({ 'system.processes': new BackendCallError('method', 'unknown method') })
  await act(() => root.render(<TooltipProvider><ResourcePanel targetId="ssh1" local={false} titleId="t" /></TooltipProvider>))
  expect(request).not.toHaveBeenCalledWith('app.metrics')
  expect(host.textContent).toContain('目标服务版本较旧')
})

it('有两次以上采样时在 CPU 和内存下方画走势', async () => {
  respond()
  const history = [{ at: 0, cpu: 10, memory: 40 }, { at: 5000, cpu: 30, memory: 42 }]
  const render = (samples: typeof history) => act(() => root.render(<TooltipProvider>
    <ResourcePanel targetId="local" local titleId="title" history={samples} /></TooltipProvider>))
  await render(history)
  expect([...host.querySelectorAll('[role="img"]')].map((item) => item.getAttribute('aria-label')).filter((label) => label?.includes('最近')))
    .toEqual(['CPU最近 5s：最低 10.0%，最高 30.0%', '内存最近 5s：最低 40.0%，最高 42.0%'])
  await render(history.slice(0, 1))
  expect(host.querySelector('[aria-label*="最近"]')).toBeNull()
})

it('面板同时列出普通和超限盘，手动刷新会更新底栏采样', async () => {
  respond()
  const onRefreshMetrics = vi.fn()
  const disks = diskReadings([
    { path: '/', used: 950 * MiB, total: 1000 * MiB },
    { path: '/data', used: 98 * 1024 * MiB, total: 100 * 1024 * MiB },
  ])
  await act(() => root.render(<TooltipProvider>
    <ResourcePanel targetId="ssh1" local={false} titleId="t" disks={disks} onRefreshMetrics={onRefreshMetrics} />
  </TooltipProvider>))
  const section = host.querySelector('section[aria-label="磁盘"]')!
  expect(section.textContent).toContain('/95%950 MiB / 1000 MiB')
  expect(section.textContent).toContain('/data98%98 GiB / 100 GiB')
  expect([...section.querySelectorAll('.text-qn-warn')].map((item) => item.textContent)).toEqual(['98%'])
  await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="刷新"]')!.click())
  expect(onRefreshMetrics).toHaveBeenCalledOnce()
})
