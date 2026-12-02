// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { RgPluginInfo, RgPluginStatus } from '@qn/protocol'
import { LOCAL_TARGET, type SshTarget, type Target } from '../../../../shared/backendApi'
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

it('导入 ccusage 后可以取消批量分发并单独安装，安装后只刷新工具状态', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('qn', { openFile: vi.fn().mockResolvedValue('/offline/ccusage.qnplugin'), requestPort: vi.fn() })
  const previousTargets = useTargets.getState()
  useTargets.setState({ targets: [LOCAL_TARGET], selectedId: 'local', states: { local: { id: 'local', state: 'ready' } } })
  const info: RgPluginInfo = { platform: 'linux-x64', version: '20.1.2', sha256: 'a'.repeat(64) }
  const installed: RgPluginStatus = { platform: info.platform, source: 'managed', version: info.version, installed: info }
  const request = vi.mocked(call)
  request.mockResolvedValueOnce([]).mockResolvedValueOnce({ platform: info.platform, source: 'missing' })
    .mockResolvedValueOnce({ ...info, tool: 'ccusage' }).mockResolvedValueOnce([info])
    .mockResolvedValueOnce({ platform: info.platform, source: 'missing' })
    .mockResolvedValueOnce(installed).mockResolvedValueOnce(installed)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><PluginsSection visible={(id) => id === 'ccusage-tool'} /></TooltipProvider>))
    const button = (label: string, parent: ParentNode = host) => [...parent.querySelectorAll('button')].find((node) => node.textContent === label)!
    await act(() => button('导入离线包').click())
    expect(request).toHaveBeenCalledWith('plugins.import', { path: '/offline/ccusage.qnplugin' })
    expect(host.textContent).toContain('已导入 ccusage 20.1.2 · linux-x64')
    expect(request.mock.calls.some(([method]) => method === 'plugins.install')).toBe(false)
    await act(() => button('取消', document.querySelector('[role="dialog"]')!).click())
    await act(() => button('安装 ccusage 20.1.2').click())
    await act(() => button('安装', document.querySelector('[role="dialog"]')!).click())
    expect(request).toHaveBeenCalledWith('plugins.install', { id: 'local', tool: 'ccusage', info })
    expect(request).toHaveBeenLastCalledWith('plugins.status', { id: 'local', tool: 'ccusage' })
    expect(host.textContent).toContain('托管 ccusage 20.1.2')
    expect(host.querySelector('[aria-label="ccusage 用量报表"]')).toBeNull()
    expect(request.mock.calls.some(([method]) => method.startsWith('usageReports.'))).toBe(false)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(previousTargets, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})

it('批量分发在确认后逐台安装所选目标，继续处理单台失败并可从缓存重新分发', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('qn', { openFile: vi.fn().mockResolvedValue('/offline/rg.qnplugin'), requestPort: vi.fn() })
  const previousTargets = useTargets.getState()
  const ssh = (id: string, name: string): SshTarget => ({
    id, name, kind: 'ssh', host: `${id}.example`, port: 22, username: 'user', auth: { kind: 'agent' },
  })
  const targets: Target[] = [LOCAL_TARGET, ssh('remote', '远端 Linux'), ssh('excluded', '手动排除'), ssh('windows', '远端 Windows'),
    ssh('offline', '离线主机'), ssh('current', '已有同一版本'), ssh('outdated', '旧版服务'),
    { id: 'direct', kind: 'direct', name: '纯直连主机', host: 'direct.example', port: 47390, fingerprint: 'f'.repeat(64) }]
  useTargets.setState({ targets, selectedId: 'remote', states: Object.fromEntries(targets
    .filter(({ id }) => id !== 'offline').map(({ id }) => [id, { id, state: 'ready' }])) })
  const info: RgPluginInfo = { platform: 'linux-x64', version: '14.0.0', sha256: 'a'.repeat(64) }
  const previous: RgPluginInfo = { ...info, version: '13.0.0', sha256: 'b'.repeat(64) }
  const installed: RgPluginStatus = { platform: info.platform, source: 'managed', version: info.version, installed: info }
  const statuses: Record<string, RgPluginStatus> = {
    remote: { ...installed, version: previous.version, installed: previous },
    windows: { platform: 'win32-x64', source: 'missing' },
    current: installed,
  }
  let localInstallFails = true
  const request = vi.mocked(call)
  request.mockImplementation(async (method, ...args) => {
    const { id } = (args[0] ?? {}) as { id: string }
    if (method === 'plugins.list') return [info]
    if (method === 'plugins.import') return { ...info, tool: 'rg' }
    if (method === 'plugins.status') {
      if (id === 'outdated') throw new Error('请先更新目标 Server 再管理插件')
      return statuses[id] ?? { platform: info.platform, source: 'missing' }
    }
    if (method === 'plugins.install') {
      if (id === 'local' && localInstallFails) throw new Error('插件版本自检失败')
      statuses[id] = installed
      return installed
    }
    throw new Error(`Unexpected method ${method}`)
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    const button = (label: string, parent: ParentNode) => [...parent.querySelectorAll('button')].find((node) => node.textContent === label)!
    const installCalls = () => request.mock.calls.filter(([method]) => method === 'plugins.install')
    await act(() => root.render(<TooltipProvider><PluginsSection visible={(id) => id === 'ripgrep'} /></TooltipProvider>))
    await act(() => button('导入离线包', host).click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('批量分发 rg 14.0.0')
    expect(dialog.textContent).toContain(`SHA-256 ${info.sha256}`)
    expect(dialog.textContent).toContain('替换托管版本 13.0.0')
    expect(dialog.textContent).toContain('平台不匹配 · win32-x64')
    expect(dialog.textContent).toContain('未连接')
    expect(dialog.textContent).toContain('纯直连，仅可查看')
    expect(dialog.textContent).toContain('已安装此版本')
    expect(dialog.textContent).toContain('检测失败 · 请先更新目标 Server 再管理插件')
    const checkboxes = [...dialog.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')]
    expect(checkboxes).toHaveLength(4)
    expect(installCalls()).toEqual([])

    await act(() => checkboxes[0]!.click())
    expect(button('分发到 0 个目标', dialog).disabled).toBe(true)
    await act(() => checkboxes[0]!.click())
    await act(() => checkboxes[3]!.click())
    await act(() => button('分发到 2 个目标', dialog).click())
    expect(installCalls()).toEqual([
      ['plugins.install', { id: 'local', tool: 'rg', info }],
      ['plugins.install', { id: 'remote', tool: 'rg', info }],
    ])
    expect(dialog.textContent).toContain('安装失败 · 插件版本自检失败')
    expect(dialog.textContent).toContain('安装成功 1 个，失败 1 个')
    expect(dialog.textContent).toContain('未选中')
    expect(Array.from(host.querySelectorAll('dd'), (entry) => entry.textContent)).toEqual(['托管 rg 14.0.0', '14.0.0', '14.0.0'])

    localInstallFails = false
    await act(() => button('重新检测', dialog).click())
    const retryCheckboxes = [...dialog.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')]
    expect(retryCheckboxes).toHaveLength(3)
    await act(() => retryCheckboxes[2]!.click())
    await act(() => button('分发到 1 个目标', dialog).click())
    expect(installCalls().slice(2)).toEqual([['plugins.install', { id: 'local', tool: 'rg', info }]])
    expect(dialog.textContent).toContain('安装成功 1 个，失败 0 个')

    await act(() => button('完成', dialog).click())
    await act(() => button('批量分发', host).click())
    const reopened = document.querySelector('[role="dialog"]')!
    expect(reopened.textContent?.match(/已安装此版本/g)).toHaveLength(3)
    expect(button('分发到 1 个目标', reopened).disabled).toBe(false)
    expect(installCalls()).toHaveLength(3)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(previousTargets, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})
