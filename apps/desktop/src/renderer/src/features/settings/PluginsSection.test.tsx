// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { RgPluginInfo, RgPluginStatus } from '@qn/protocol'
import { LOCAL_TARGET } from '../../../../shared/backendApi'
import { TooltipProvider } from '../../components/primitives'
import { call } from '../../lib/backend'
import { useTargets } from '../../store/targets'
import { PluginsSection } from './PluginsSection'

vi.mock('../../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/backend')>(),
  call: vi.fn(),
}))

it('分别展示实际搜索引擎、托管版与缓存包，确认替换后刷新目标状态', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousTargets = useTargets.getState()
  useTargets.setState({ targets: [LOCAL_TARGET], selectedId: 'local', states: { local: { id: 'local', state: 'ready' } } })
  const previous: RgPluginInfo = { platform: 'linux-x64', version: '13.0.0', sha256: '0'.repeat(64) }
  const candidate: RgPluginInfo = { ...previous, version: '14.0.0', sha256: '1'.repeat(64) }
  const installed: RgPluginStatus = { platform: 'linux-x64', source: 'system', version: '15.0.0', installed: previous }
  const updated = { ...installed, installed: candidate }
  const request = vi.mocked(call)
  request.mockResolvedValueOnce([candidate]).mockResolvedValueOnce(installed)
    .mockResolvedValueOnce(updated).mockResolvedValueOnce(updated)

  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><PluginsSection visible={(id) => id === 'ripgrep'} /></TooltipProvider>))
    expect(Array.from(host.querySelectorAll('dd'), (entry) => entry.textContent)).toEqual(['系统 rg 15.0.0', '13.0.0', '14.0.0'])
    const replace = Array.from(host.querySelectorAll('button')).find((button) => button.textContent === '替换托管版')!
    await act(() => replace.click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('本机')
    expect(dialog.textContent).toContain('当前托管版本 13.0.0，离线包版本 14.0.0')
    const confirm = Array.from(dialog.querySelectorAll('button')).find((button) => button.textContent === '替换')!
    await act(() => confirm.click())
    expect(request).toHaveBeenNthCalledWith(3, 'plugins.install', { id: 'local', info: candidate })
    expect(request).toHaveBeenNthCalledWith(4, 'plugins.status', { id: 'local' })
    expect(Array.from(host.querySelectorAll('dd'), (entry) => entry.textContent)).toEqual(['系统 rg 15.0.0', '14.0.0', '14.0.0'])
    expect(host.textContent).not.toContain('替换托管版')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(previousTargets, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})

it('在选中目标导入 PowerShell 导出的报表，随后可移除', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousTargets = useTargets.getState()
  useTargets.setState({ targets: [LOCAL_TARGET], selectedId: 'local', states: {} })
  const day = { date: '2026-12-01', totalTokens: 35, inputTokens: 5, outputTokens: 10, cacheReadTokens: 15, cacheCreationTokens: 5 }
  const text = JSON.stringify({ daily: [day] })
  const bytes = Uint16Array.from([0xfeff, ...Array.from(text, (char) => char.charCodeAt(0))])
  const file = { size: bytes.byteLength, arrayBuffer: async () => bytes.buffer }
  const request = vi.mocked(call)
  request.mockResolvedValueOnce([]).mockResolvedValueOnce({})
    .mockResolvedValueOnce({ importedAt: Date.now(), daily: [day] }).mockResolvedValueOnce(undefined)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><PluginsSection visible={(id) => id === 'ccusage-reports'} /></TooltipProvider>))
    const input = host.querySelector('input[type="file"]')!
    Object.defineProperty(input, 'files', { value: [file] })
    await act(() => input.dispatchEvent(new Event('change', { bubbles: true })))
    expect(request).toHaveBeenCalledWith('usageReports.import', { targetId: 'local', agent: 'claude', text })
    expect(host.textContent).toContain('35tokens')
    const remove = [...host.querySelectorAll('button')].find((button) => button.textContent === '移除报表')!
    await act(() => remove.click())
    expect(request).toHaveBeenCalledWith('usageReports.remove', { targetId: 'local', agent: 'claude' })
    expect(host.textContent).not.toContain('35tokens')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(previousTargets, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})

it('目标连通时优先显示 ccusage，刷新不可用时改用已导入的报表', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousTargets = useTargets.getState()
  useTargets.setState({ targets: [LOCAL_TARGET], selectedId: 'local', states: { local: { id: 'local', state: 'ready' } } })
  const day = { date: '2026-12-01', totalTokens: 50, inputTokens: 50, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
  const manual = { importedAt: Date.now(), daily: [{ ...day, totalTokens: 20, inputTokens: 20 }] }
  const live = { source: 'ccusage', readAt: Date.now(), daily: [day] }
  const request = vi.mocked(call)
  request.mockResolvedValueOnce([]).mockResolvedValueOnce({ platform: 'win32-x64', source: 'missing' })
    .mockResolvedValueOnce({ claude: manual }).mockResolvedValueOnce(live).mockResolvedValueOnce(null)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><PluginsSection visible={(id) => id === 'ccusage-reports'} /></TooltipProvider>))
    expect(request).toHaveBeenCalledWith('usageReports.read', { targetId: 'local', agent: 'claude' })
    expect(host.textContent).toContain('来源 ccusage · 读取时间')
    expect(host.textContent).toContain('50tokens')
    const refresh = [...host.querySelectorAll('button')].find((button) => button.textContent === '刷新用量报表')!
    await act(() => refresh.click())
    expect(host.textContent).toContain('来源 ccusage 导入报表')
    expect(host.textContent).toContain('20tokens')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(previousTargets, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})

it('统一导入入口识别 ccusage，确认安装后补读报表', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('qn', { openFile: vi.fn().mockResolvedValue('/offline/ccusage.qnplugin') })
  const previousTargets = useTargets.getState()
  useTargets.setState({ targets: [LOCAL_TARGET], selectedId: 'local', states: { local: { id: 'local', state: 'ready' } } })
  const info: RgPluginInfo = { platform: 'linux-x64', version: '20.1.2', sha256: 'a'.repeat(64) }
  const installed: RgPluginStatus = { platform: info.platform, source: 'managed', version: info.version, installed: info }
  const request = vi.mocked(call)
  request.mockResolvedValueOnce([]).mockResolvedValueOnce({ platform: info.platform, source: 'missing' })
    .mockResolvedValueOnce({}).mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ ...info, tool: 'ccusage' }).mockResolvedValueOnce([info])
    .mockResolvedValueOnce(installed).mockResolvedValueOnce(installed).mockResolvedValueOnce(null)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><PluginsSection visible={(id) => id === 'ccusage-reports'} /></TooltipProvider>))
    const button = (label: string, parent: ParentNode = host) => [...parent.querySelectorAll('button')].find((node) => node.textContent === label)!
    await act(() => button('导入离线包').click())
    expect(request).toHaveBeenCalledWith('plugins.import', { path: '/offline/ccusage.qnplugin' })
    expect(host.textContent).toContain('已导入 ccusage 20.1.2 · linux-x64')
    expect(request.mock.calls.some(([method]) => method === 'plugins.install')).toBe(false)
    await act(() => button('安装 ccusage 20.1.2').click())
    await act(() => button('安装', document.querySelector('[role="dialog"]')!).click())
    expect(request).toHaveBeenCalledWith('plugins.install', { id: 'local', tool: 'ccusage', info })
    expect(request.mock.calls.filter(([method]) => method === 'usageReports.read')).toHaveLength(2)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(previousTargets, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})
