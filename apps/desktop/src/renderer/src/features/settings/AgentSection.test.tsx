// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, expect, it, vi } from 'vitest'
import { useTargets } from '../../store/targets'
import { BackendCallError } from '../../lib/backend'
import { AgentInstallDialog } from './AgentInstallDialog'
import { AgentSection } from './AgentSection'
import { SETTINGS_AGENT_INFO, defaultAppSettings } from './settingsModel'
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

it('按目标机选择后自动检测，Agent 行可折叠，只有确认后才按当前配置重启选中的 Agent', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  call.mockImplementation(async (_method, args) => {
    const method = (args as { method?: string })?.method
    if (method === 'agent.probe') return { found: true, path: 'C:\\bin\\claude.exe' }
    if (method === 'agent.authStatus') return { status: 'loggedIn' }
    if (method === 'agent.updates') return { checkedAt: 1, agents: [
      { agent: 'claude', installed: '1.0.0', latest: '2.0.0', updateAvailable: true, method: 'native', command: 'claude update' },
    ] }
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
    selectedId: 'remote',
  })
  useSettings.setState({
    loaded: true,
    settings: { ...defaultAppSettings(), agents: { remote: {
      claude: { enabled: true, path: 'C:\\bin\\claude.exe', configDir: 'C:\\profile' },
    } } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const button = (parent: ParentNode, label: string) =>
    Array.from(parent.querySelectorAll('button')).find((item) => item.textContent?.trim() === label)!

  try {
    await act(() => root.render(<AgentSection visible={(id) => id === 'agents'} searching={false} />))
    expect(host.querySelector('[aria-label="目标机"]')?.textContent).toBe('WinDev')
    const target = host.querySelector<HTMLElement>('section[aria-label="WinDev"]')!
    expect(target).toBeTruthy()
    // 选中的目标已连接时自动检测三个 Agent，并读取一次新版本信息（daemon 每天最多联网一次）。
    expect(call).toHaveBeenCalledTimes(4)
    expect(call).toHaveBeenCalledWith('server.req', {
      targetId: 'remote', method: 'agent.updates', params: { claudePath: 'C:\\bin\\claude.exe' },
    })
    expect(call).toHaveBeenCalledWith('server.req', {
      targetId: 'remote', method: 'agent.probe', params: { agent: 'claude', path: 'C:\\bin\\claude.exe' },
    })
    call.mockClear()
    const summary = Array.from(target.querySelectorAll('summary'))
      .find((item) => item.textContent?.startsWith('Claude'))!
    const row = summary.parentElement!
    expect(summary.textContent).toContain('可升级到 2.0.0')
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
    const guidance = (agent: string) => target.querySelector(`dl[aria-label="${agent} 能力"]`)!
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
    expect(dialog.textContent).toContain('定时唤醒和循环将丢失')
    expect(call).not.toHaveBeenCalled()
    await act(() => button(dialog, '强制重启').click())
    expect(call).toHaveBeenCalledExactlyOnceWith('server.req', {
      targetId: 'remote', method: 'agent.restart',
      params: { agent: 'claude', claudeSdk: true, claudePath: 'C:\\bin\\claude.exe', claudeConfigDir: 'C:\\profile' },
    })
    expect(row.querySelector('[role="status"]')?.textContent).toBe('已重启')
    for (const [result, text] of [
      [{ stoppedPids: [101], pid: 202 }, '已重启（PID 101 → 202）'],
      [{ stoppedPids: [101, 102] }, '已结束旧进程（PID 101, 102），下次使用时启动'],
      [{ stoppedPids: [], pid: 202 }, '原本未运行，已启动（PID 202）'],
      [{ stoppedPids: [] }, '原本未运行，下次使用时启动'],
    ] as const) {
      call.mockResolvedValueOnce(result)
      await act(() => button(row, '强制重启').click())
      await act(() => button(document.querySelector('[role="dialog"]')!, '强制重启').click())
      expect(row.querySelector('[role="status"]')?.textContent).toBe(text)
    }
    call.mockClear()
    await act(() => helpSummary.click())
    expect(help.open).toBe(true)
    expect(call).not.toHaveBeenCalled()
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
    // 只有 Codex 说明桌面版之外还需要 CLI。
    const codex = Array.from(host.querySelectorAll('summary')).find((item) => item.textContent?.startsWith('Codex'))!.parentElement!
    expect(codex.textContent).toContain('只装了 Codex 桌面版时')
    expect(row.textContent).not.toContain('桌面版')

    await act(() => button(row, '安装').click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('npm install --global @anthropic-ai/claude-code@latest --registry=https://registry.npmjs.org/')
    await act(() => button(dialog, 'npm 镜像').click())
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

it('选中未连接的远程目标时可直接连接，默认 Agent 已停用时给出提示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousTargets = useTargets.getState()
  const previousSettings = useSettings.getState()
  const connect = vi.fn(async () => {})
  const checkAgents = vi.fn()
  useTargets.setState({
    loaded: true,
    targets: [
      { id: 'local', kind: 'local', name: '本机' },
      { id: 'idle', kind: 'ssh', name: 'Idle', host: 'idle.test', port: 22, username: 'user', auth: { kind: 'agent' } },
    ],
    states: {},
    selectedId: 'idle',
    connect,
  })
  useSettings.setState({
    loaded: true,
    settings: { ...defaultAppSettings(), defaultAgents: { idle: 'claude' }, agents: { idle: { claude: { enabled: false } } } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(<AgentSection visible={() => true} searching={false} onCheckAgents={checkAgents} />))
    // 安装与登录说明里可回到首次使用引导的「准备 AI 助手」一步。
    const guide = Array.from(host.querySelectorAll('button')).find((item) => item.textContent === '按引导检查 Agent')!
    await act(() => guide.click())
    expect(checkAgents).toHaveBeenCalledOnce()
    const idle = host.querySelector<HTMLElement>('section[aria-label="Idle"]')!
    expect(host.querySelector('section[aria-label="本机"]')).toBeNull()
    const connectButton = Array.from(idle.querySelectorAll('header button')).find((item) => item.textContent === '连接') as HTMLButtonElement
    await act(() => connectButton.click())
    expect(connect).toHaveBeenCalledWith('idle')
    expect(host.textContent).toContain('Claude 已停用，新对话会自动选择其他已启用的 Agent。')
    // 目标未连接时不自动检测。
    expect(call).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(previousTargets, true)
    useSettings.setState(previousSettings, true)
    vi.unstubAllGlobals()
  }
})

it('按目标机保存 Claude 对话模式，未设置时选中 SDK', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousTargets = useTargets.getState()
  const previousSettings = useSettings.getState()
  useTargets.setState({
    loaded: true,
    targets: [{ id: 'local', kind: 'local', name: '本机' }],
    states: {},
    selectedId: 'local',
  })
  useSettings.setState({ loaded: true, settings: defaultAppSettings(), update })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<AgentSection visible={(id) => id === 'terminalView'} searching={false} />))
    const group = host.querySelector<HTMLElement>('[aria-label="Claude 对话模式"]')!
    const options = Array.from(group.querySelectorAll('button'))
    expect(options.map((item) => item.textContent)).toEqual(['终端', '终端聊天', 'SDK'])
    expect(options.map((item) => item.getAttribute('aria-checked') ?? item.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true'])
    await act(() => options[1]!.click())
    expect(update).toHaveBeenCalledExactlyOnceWith({ agents: { local: { claude: { terminalView: 'chat' } } } })
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(previousTargets, true)
    useSettings.setState(previousSettings, true)
    vi.unstubAllGlobals()
  }
})

it('Windows 目标没有 npm 时展示官方脚本命令，再次确认后才执行', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const onInstalled = vi.fn()
  const result = { path: 'C:\\codex.exe', version: '0.172.0', autoResolved: true }
  call.mockImplementation(async (_method, args) => {
    if ((args as { params: { method?: string } }).params.method === 'script') return result
    throw new BackendCallError('npm_missing_script_available', '目标机未找到 npm，请先安装 Node.js')
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const dialog = () => document.querySelector('[role="dialog"]')!
  const button = (label: string) => Array.from(dialog().querySelectorAll('button')).find((item) => item.textContent?.trim() === label)
  try {
    await act(() => root.render(<AgentInstallDialog targetId="local" targetName="本机" info={SETTINGS_AGENT_INFO[0]!}
      source="official" onSourceChange={vi.fn()} onInstalled={onInstalled} onClose={vi.fn()} returnFocus={{ current: null }} />))
    await act(() => button('安装')!.click())
    expect(call).toHaveBeenCalledTimes(1)
    expect(dialog().querySelector('[role="status"]')?.textContent).toContain('目标机没有 npm')
    expect(dialog().querySelector('code')?.textContent).toContain('irm https://chatgpt.com/codex/install.ps1 | iex')
    expect(dialog().textContent).not.toContain('npm install')

    const confirm = button('用官方脚本安装')!
    await act(() => { confirm.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })) })
    expect(call).toHaveBeenCalledTimes(1)
    await act(() => confirm.click())
    expect(call).toHaveBeenLastCalledWith('server.req', {
      targetId: 'local', method: 'agent.install', params: { agent: 'codex', source: 'official', method: 'script' },
    })
    expect(onInstalled).toHaveBeenCalledExactlyOnceWith(result)
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
