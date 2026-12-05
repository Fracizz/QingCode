// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, expect, it, vi } from 'vitest'
import { useTargets } from '../../store/targets'
import { AgentSection } from './AgentSection'
import { defaultAppSettings } from './settingsModel'
import { useSettings } from './settingsStore'

const call = vi.hoisted(() => vi.fn(async (_method: string, _args?: unknown): Promise<unknown> => ({})))
const update = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('../../lib/backend', async (original) => ({
  ...await original<typeof import('../../lib/backend')>(),
  call,
}))

beforeEach(() => {
  call.mockReset()
  call.mockImplementation(async () => ({}))
  update.mockClear()
})

it('按目标和 Agent 折叠，只有确认后才按当前配置重启选中的 Agent', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  call.mockImplementation(async (_method, args) => {
    const method = (args as { method?: string })?.method
    if (method === 'agent.probe') return { found: true, path: 'C:\\bin\\claude.exe' }
    if (method === 'agent.authStatus') return { status: 'loggedIn' }
    return {}
  })
  const previousTargets = useTargets.getState()
  const previousSettings = useSettings.getState()
  useTargets.setState({
    loaded: true,
    targets: [
      { id: 'local', kind: 'local', name: '本机' },
      { id: 'remote', kind: 'ssh', name: 'WinDev', host: 'dev.test', port: 22, username: 'user', auth: { kind: 'agent' } },
    ],
    states: { remote: { id: 'remote', state: 'ready' } },
  })
  useSettings.setState({
    loaded: true,
    settings: { ...defaultAppSettings(), agents: { remote: {
      claude: { enabled: true, path: 'C:\\bin\\claude.exe', configDir: 'C:\\profile' },
    } } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const findDetails = (name: string) => Array.from(host.querySelectorAll('summary'))
    .find((summary) => summary.textContent?.includes(name) && !summary.closest('details')?.parentElement?.closest('details'))!
  const button = (parent: ParentNode, label: string) =>
    Array.from(parent.querySelectorAll('button')).find((item) => item.textContent?.trim() === label)!

  try {
    await act(() => root.render(<AgentSection visible={(id) => id === 'agents'} searching={false} />))
    expect(findDetails('本机').parentElement).toHaveProperty('open', true)
    const target = findDetails('WinDev')
    expect(target.parentElement).toHaveProperty('open', false)
    await act(() => target.click())
    expect(target.parentElement).toHaveProperty('open', true)
    // 目标卡片展开且已连接时自动检测三个 Agent，折叠行显示版本和安装状态。
    expect(call).toHaveBeenCalledTimes(3)
    expect(call).toHaveBeenCalledWith('server.req', {
      targetId: 'remote', method: 'agent.probe', params: { agent: 'claude', path: 'C:\\bin\\claude.exe' },
    })
    call.mockClear()
    const summary = Array.from(target.parentElement!.querySelectorAll('summary'))
      .find((item) => item.textContent?.startsWith('Claude'))!
    const row = summary.parentElement!
    expect(row).toHaveProperty('open', false)
    await act(() => summary.click())
    expect(row).toHaveProperty('open', true)
    // 已自动检测过，展开不重复查安装；显式检测认证时也不重复查安装。
    expect(call).not.toHaveBeenCalled()
    await act(() => button(row, '检测认证').click())
    expect(call).toHaveBeenCalledExactlyOnceWith('server.req', {
      targetId: 'remote', method: 'agent.authStatus',
      params: { agent: 'claude', claudePath: 'C:\\bin\\claude.exe', claudeConfigDir: 'C:\\profile', force: true },
    })
    expect(row.textContent).toContain('已登录')
    const guidance = (agent: string) => target.parentElement!.querySelector(`dl[aria-label="${agent} 能力"]`)!
    const help = guidance('Claude').closest('details')!
    const helpSummary = help.querySelector('summary')!
    expect(helpSummary.textContent).toBe('对话功能说明')
    expect(help.open).toBe(false)
    expect(button(row, '强制重启').compareDocumentPosition(help) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await act(() => helpSummary.click())
    expect(help.open).toBe(true)
    expect(guidance('Claude').textContent).toContain('点击建议或按 Tab 即可填入')
    expect(guidance('Claude').textContent).toContain('选择「请求批准」')
    await act(() => helpSummary.click())
    expect(help.open).toBe(false)
    expect(row).toHaveProperty('open', true)
    expect(call).toHaveBeenCalledTimes(1)
    expect(guidance('Codex').textContent).toContain('需要 Codex CLI 0.172.0 或更新版本')
    expect(guidance('Pi').querySelector('code')?.textContent).toBe('pi install npm:@kliebhan/pi-prompt-autocomplete')
    expect(guidance('Pi').textContent).toContain('只对命中规则的 Bash 命令弹出确认')
    call.mockClear()

    await act(() => button(row, '强制重启').click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('WinDev')
    expect(dialog.textContent).toContain('Claude')
    expect(call).not.toHaveBeenCalled()
    await act(() => button(dialog, '强制重启').click())
    expect(call).toHaveBeenCalledExactlyOnceWith('server.req', {
      targetId: 'remote', method: 'agent.restart',
      params: { agent: 'claude', claudePath: 'C:\\bin\\claude.exe', claudeConfigDir: 'C:\\profile' },
    })
    expect(row.querySelector('[role="status"]')?.textContent).toBe('已重启')
    await act(() => helpSummary.click())
    expect(help.open).toBe(true)
    expect(call).toHaveBeenCalledTimes(1)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(previousTargets, true)
    useSettings.setState(previousSettings, true)
    vi.unstubAllGlobals()
  }
})

it('未安装时可选安装源并一键安装，自动解析不到时保存安装路径', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousTargets = useTargets.getState()
  const previousSettings = useSettings.getState()
  const installedPath = 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'
  call.mockImplementation(async (_method: string, args?: unknown) => {
    const method = (args as { method: string }).method
    if (method === 'agent.probe') return { found: false, path: '', error: '未找到可执行文件' }
    if (method === 'agent.install') {
      return { path: installedPath, version: '2.1.333', autoResolved: false }
    }
    return {}
  })
  useTargets.setState({
    loaded: true,
    targets: [{ id: 'local', kind: 'local', name: '本机' }],
    states: { local: { id: 'local', state: 'ready' } },
  })
  useSettings.setState({ loaded: true, settings: defaultAppSettings(), update })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const button = (parent: ParentNode, label: string) =>
    Array.from(parent.querySelectorAll('button')).find((item) => item.textContent?.trim() === label)!

  try {
    await act(() => root.render(<AgentSection visible={(id) => id === 'agents'} searching={false} />))
    const summary = Array.from(host.querySelectorAll('summary')).find((item) => item.textContent?.startsWith('Claude'))!
    const row = summary.parentElement!
    // 自动检测后折叠行只显示「未安装」，并直接提供安装按钮。
    expect(summary.textContent).toContain('未安装')
    expect(summary.textContent).not.toContain('已启用')
    expect(button(summary, '安装')).toBeTruthy()
    await act(() => summary.click())
    expect(row).toHaveProperty('open', true)
    expect(button(summary, '安装')).toBeUndefined()

    await act(() => button(row, '安装').click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('npm install --global @anthropic-ai/claude-code@latest --registry=https://registry.npmjs.org/')
    await act(() => button(dialog, '中国镜像').click())
    expect(update).toHaveBeenCalledWith({ general: { agentInstallSource: 'china' } })
    expect(call).not.toHaveBeenCalledWith('server.req', expect.objectContaining({ method: 'agent.install' }))

    // 设置写入由 store 回填，这里直接模拟回填后的状态。
    await act(() => useSettings.setState({
      settings: { ...defaultAppSettings(), general: { ...defaultAppSettings().general, agentInstallSource: 'china' } },
    }))
    const reopened = document.querySelector('[role="dialog"]')!
    expect(reopened.textContent).toContain('--registry=https://registry.npmmirror.com/')
    await act(() => button(reopened, '安装').click())
    expect(call).toHaveBeenCalledWith('server.req', {
      targetId: 'local', method: 'agent.install', params: { agent: 'claude', source: 'china' },
    })
    expect(update).toHaveBeenCalledWith({ agents: { local: { claude: { path: installedPath } } } })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(row.textContent).toContain('2.1.333')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(previousTargets, true)
    useSettings.setState(previousSettings, true)
    vi.unstubAllGlobals()
  }
})

it('未连接的远程目标收进其他目标并可直接连接，默认 Agent 已停用时给出提示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousTargets = useTargets.getState()
  const previousSettings = useSettings.getState()
  const connect = vi.fn(async () => {})
  useTargets.setState({
    loaded: true,
    targets: [
      { id: 'local', kind: 'local', name: '本机' },
      { id: 'idle', kind: 'ssh', name: 'Idle', host: 'idle.test', port: 22, username: 'user', auth: { kind: 'agent' } },
    ],
    states: {},
    connect,
  })
  useSettings.setState({
    loaded: true,
    settings: { ...defaultAppSettings(), defaultAgents: { local: 'claude' }, agents: { local: { claude: { enabled: false } } } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(<AgentSection visible={() => true} searching={false} />))
    const others = Array.from(host.querySelectorAll('summary')).find((item) => item.textContent === '其他目标（1）')!
    const group = others.parentElement as HTMLDetailsElement
    expect(group.open).toBe(false)
    const idle = Array.from(group.querySelectorAll('summary')).find((item) => item.textContent?.includes('Idle'))!
    const connectButton = Array.from(idle.querySelectorAll('button')).find((item) => item.textContent === '连接')!
    await act(() => connectButton.click())
    expect(connect).toHaveBeenCalledWith('idle')
    expect((idle.parentElement as HTMLDetailsElement).open).toBe(false)
    expect(host.textContent).toContain('Claude 已停用，新对话会自动选择其他已启用的 Agent。')
    // 本机未连接时不自动检测。
    expect(call).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(previousTargets, true)
    useSettings.setState(previousSettings, true)
    vi.unstubAllGlobals()
  }
})
