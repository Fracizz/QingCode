// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CodexPluginInventory } from '@qn/protocol'
import { TooltipProvider } from '../../components/primitives'
import { BackendCallError } from '../../lib/backend'
import { useCodex } from '../../store/codex'
import { AgentPluginsSection } from './AgentPluginsSection'
import { useSettings } from './settingsStore'

const call = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<unknown>>())
vi.mock('../../lib/backend', async (original) => ({
  ...await original<typeof import('../../lib/backend')>(),
  call,
}))

function inventory(name: string): CodexPluginInventory {
  return { plugins: [{ id: name, name, enabled: true, source: 'git', marketplace: 'team', version: '1.0.0' }], partial: false }
}

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
const initialSettings = useSettings.getState()

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  useSettings.setState({ loaded: true })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useSettings.setState(initialSettings, true)
  call.mockReset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function render(targetId: string) {
  return act(() => root.render(<TooltipProvider>
    <AgentPluginsSection targetId={targetId} targetName={targetId} ready />
  </TooltipProvider>))
}

function click(label: string) {
  const button = Array.from(host.querySelectorAll('button')).find((item) => item.textContent === label)!
  return act(() => button.click())
}

it('切换目标后丢弃旧目标的返回结果并展示新目标的插件信息', async () => {
  let finishLocal!: (value: unknown) => void
  call.mockImplementationOnce(() => new Promise((resolve) => { finishLocal = resolve }))
    .mockResolvedValueOnce(inventory('SSH 插件'))
  const ensureOpen = vi.spyOn(useCodex.getState(), 'ensureOpen')
  await render('local')
  expect(call).not.toHaveBeenCalled()
  await click('读取已安装插件')
  await render('remote')
  await click('读取已安装插件')
  await act(() => finishLocal(inventory('本机插件')))
  expect(call.mock.calls).toEqual([
    ['server.req', { targetId: 'local', method: 'plugins.codexInstalled', params: {} }],
    ['server.req', { targetId: 'remote', method: 'plugins.codexInstalled', params: {} }],
  ])
  expect(ensureOpen).not.toHaveBeenCalled()
  expect(host.textContent).toContain('SSH 插件')
  expect(host.textContent).toContain('版本 1.0.0 · 来源 team / Git')
  expect(host.textContent).toContain('已启用')
  expect(host.textContent).not.toContain('本机插件')
})

it('只有显式点击才启动 Codex，旧目标仍然显示 CLI 管理方式', async () => {
  const ensureOpen = vi.spyOn(useCodex.getState(), 'ensureOpen').mockResolvedValue(true)
  call.mockRejectedValueOnce(new BackendCallError('agent_unavailable', 'Codex 尚未运行'))
    .mockRejectedValueOnce(new BackendCallError('method', '未知方法'))
  await render('local')
  await click('读取已安装插件')
  expect(ensureOpen).not.toHaveBeenCalled()
  await click('打开 Codex 并读取')
  expect(ensureOpen).toHaveBeenCalledExactlyOnceWith('local', 'codex')
  expect(host.textContent).toContain('当前 Codex 或目标服务版本不支持读取插件')
  expect(host.textContent).toContain('codex plugin add')
  expect(host.textContent).toContain('codex plugin remove')
})
