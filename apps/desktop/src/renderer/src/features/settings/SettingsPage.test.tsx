// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { addEnglishMessages, getLocale, setLocale } from '@qn/codex-client'
import sharedEn from '../../../../../../../packages/codex-client/src/i18n/shared.en'
import { LOCAL_TARGET } from '../../../../shared/backendApi'
import featuresEn from '../../i18n/features.en'
import { call } from '../../lib/backend'
import { useTargets } from '../../store/targets'
import { SettingsPage } from './SettingsPage'
import { TranslationSection } from './TranslationSection'
import { useSettingsDialog } from './dialogState'
import { readLocalFontFamilies, type LocalFontFamily } from './localFonts'
import { defaultAppSettings, mergeAppSettings } from './settingsModel'
import { useSettings } from './settingsStore'

vi.mock('../../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/backend')>(),
  call: vi.fn(),
}))

vi.mock('./localFonts', () => ({ readLocalFontFamilies: vi.fn() }))

it('默认权限在 Agent 分区，当前档位和下拉选项使用访问模式盾牌图标', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => {} })
  const previousSettings = useSettings.getState()
  const previousDialog = useSettingsDialog.getState()
  const settings = previousSettings.settings
  useSettings.setState({ load: async () => {}, settings: {
    ...settings, general: { ...settings.general, globalAccessModes: { codex: 'auto', claude: 'default' } },
  } })
  const previousTargets = useTargets.getState()
  useTargets.setState({ loaded: true, targets: [], states: {} })
  useSettingsDialog.setState({ open: true, section: 'agents' })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(<SettingsPage />))
    for (const [agent, current] of [['Codex', 'shield-check'], ['Claude', 'shield']]) {
      const trigger = host.querySelector<HTMLButtonElement>(`button[aria-label="${agent} 默认权限"]`)!
      expect(trigger.querySelector(`svg.lucide-${current}[aria-hidden="true"]`)).toBeTruthy()
      await act(() => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
      const options = Array.from(document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]'))
      expect(options.map((option) => option.querySelector('svg.lucide')?.classList[1]))
        .toEqual(['lucide-shield', 'lucide-shield-check', 'lucide-shield-off'])
      expect(options.find((option) => option.dataset.state === 'checked')?.querySelector('svg.lucide-check')).toBeTruthy()
      await act(() => options[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    }
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettings.setState(previousSettings, true)
    useSettingsDialog.setState(previousDialog, true)
    useTargets.setState(previousTargets, true)
    if (scrollIntoView) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoView)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    vi.unstubAllGlobals()
  }
})

it('无匹配时可进入外观，Esc 从跨分类搜索返回外观并保留输入焦点', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousSettings = useSettings.getState()
  const previousDialog = useSettingsDialog.getState()
  useSettings.setState({ load: async () => {} })
  useSettingsDialog.setState({ open: true, section: 'general' })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<SettingsPage />))
    const input = host.querySelector<HTMLInputElement>('input[aria-label="搜索设置"]')!
    const search = async (value: string) => {
      await act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    await search('xyz123')
    expect(host.textContent).toContain('没有匹配的设置项')
    const appearance = Array.from(host.querySelectorAll('nav button')).find((item) => item.textContent === '外观') as HTMLButtonElement
    await act(() => appearance.click())
    expect(input.value).toBe('')
    expect(appearance.getAttribute('aria-current')).toBe('page')
    // 字体默认收起，只写是否调整过。搜索时直接展开。
    expect(host.querySelector('[aria-label="终端字号"]')).toBeNull()
    expect(host.textContent).toContain('均为默认')
    await search('终端字号')
    expect(host.querySelector('[aria-label="终端字号"]')).toBeTruthy()
    await search('发送快捷键')
    expect(host.querySelector('h2')?.textContent).toBe('通用')
    await act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(host.querySelector('h2')?.textContent).toBe('外观')
    expect(document.activeElement).toBe(input)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettings.setState(previousSettings, true)
    useSettingsDialog.setState(previousDialog, true)
    vi.unstubAllGlobals()
  }
})

it('字体下拉支持异步模糊搜索、键盘选择和恢复默认，终端保留等宽字体筛选', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const previousSettings = useSettings.getState()
  const previousDialog = useSettingsDialog.getState()
  const settings = previousSettings.settings
  const update = vi.fn<typeof previousSettings.update>(async (patch) => {
    useSettings.setState((state) => ({ settings: mergeAppSettings(state.settings, patch) }))
  })
  useSettings.setState({ load: async () => {}, update, settings: {
    ...settings, general: { ...settings.general, chatFontFamily: 'Previously Installed' },
  } })
  useSettingsDialog.setState({ open: true, section: 'appearance' })
  let supplyFonts!: (fonts: LocalFontFamily[]) => void
  const readFonts = vi.mocked(readLocalFontFamilies).mockReturnValue(new Promise((resolve) => { supplyFonts = resolve }))
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const press = (element: HTMLElement, key: string, isComposing = false) =>
    act(() => element.dispatchEvent(new KeyboardEvent('keydown', { key, isComposing, bubbles: true, cancelable: true })))
  const input = () => document.querySelector<HTMLInputElement>('input[aria-label="搜索字体"]')!
  const search = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), value)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
  const options = () => [...document.querySelectorAll<HTMLButtonElement>('[role="listbox"] [role="option"]')]

  try {
    await act(() => root.render(<SettingsPage />))
    expect(host.textContent).toContain('已调整 1 处')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="展开 · 字体与字号"]')!.click())
    const chat = host.querySelector<HTMLButtonElement>('button[aria-label="对话字体"]')!
    expect(chat.textContent).toBe('Previously Installed')
    await press(chat, 'ArrowDown')
    expect(document.activeElement).toBe(input())
    expect(options().find((option) => option.textContent === 'Previously Installed')).toBeTruthy()
    await search(' MSYH ')
    expect(options()).toHaveLength(0)

    await act(async () => {
      supplyFonts([
        { name: 'Maple Mono', monospace: true },
        { name: 'Microsoft YaHei', monospace: false },
        { name: 'Microsoft YaHei UI', monospace: false },
      ])
    })
    expect(options().map((item) => item.textContent)).toEqual(['Microsoft YaHei', 'Microsoft YaHei UI'])
    await press(input(), 'ArrowDown')
    expect(input().getAttribute('aria-activedescendant')).toBe(options()[1]!.id)
    await press(input(), 'Enter', true)
    expect(update).not.toHaveBeenCalled()
    await press(input(), 'Enter')
    expect(update).toHaveBeenLastCalledWith({ general: { chatFontFamily: 'Microsoft YaHei UI' } })
    expect(chat.textContent).toBe('Microsoft YaHei UI')
    await vi.waitFor(() => expect(document.activeElement).toBe(chat))

    await act(() => chat.click())
    expect(input().value).toBe('')
    await search('默字')
    expect(options().map((item) => item.textContent)).toEqual(['默认字体'])
    await act(() => options()[0]!.click())
    expect(update).toHaveBeenLastCalledWith({ general: { chatFontFamily: '' } })
    expect(chat.textContent).toBe('默认字体')
    await vi.waitFor(() => expect(document.activeElement).toBe(chat))

    const terminal = host.querySelector<HTMLButtonElement>('button[aria-label="终端字体"]')!
    await act(() => terminal.click())
    await search('yahei')
    expect(input().closest('[role="dialog"]')?.querySelector('[role="status"]')?.textContent).toBe('没有匹配的字体')
    await search('mapmono')
    expect(options().map((item) => item.textContent)).toEqual(['Maple Mono'])
    await press(input(), 'Escape')
    expect(terminal.getAttribute('aria-expanded')).toBe('false')
    await vi.waitFor(() => expect(document.activeElement).toBe(terminal))
    expect(update).toHaveBeenCalledTimes(2)
    expect(readFonts).toHaveBeenCalledTimes(1)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettings.setState(previousSettings, true)
    useSettingsDialog.setState(previousDialog, true)
    readFonts.mockReset()
    vi.unstubAllGlobals()
  }
})

it('在选中目标导入 PowerShell 导出的报表，随后可移除', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousTargets = useTargets.getState()
  const previousSettings = useSettings.getState()
  const previousDialog = useSettingsDialog.getState()
  useSettings.setState({ load: async () => {} })
  useTargets.setState({ targets: [LOCAL_TARGET], selectedId: 'local', states: {} })
  const day = { date: '2026-12-01', totalTokens: 35, inputTokens: 5, outputTokens: 10, cacheReadTokens: 15, cacheCreationTokens: 5 }
  const text = JSON.stringify({ daily: [day] })
  const bytes = Uint16Array.from([0xfeff, ...Array.from(text, (char) => char.charCodeAt(0))])
  const file = { size: bytes.byteLength, arrayBuffer: async () => bytes.buffer }
  const request = vi.mocked(call)
  useSettingsDialog.setState({ open: true, section: 'usage' })
  request.mockResolvedValueOnce({})
    .mockResolvedValueOnce({ importedAt: Date.now(), daily: [day] }).mockResolvedValueOnce(undefined)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<SettingsPage />))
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
    useSettings.setState(previousSettings, true)
    useSettingsDialog.setState(previousDialog, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})

it('从设置进入用量后读取 ccusage，刷新不可用时改用已导入的报表', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 11, 1, 12))
  const previousTargets = useTargets.getState()
  const previousSettings = useSettings.getState()
  const previousDialog = useSettingsDialog.getState()
  useSettings.setState({ load: async () => {} })
  useTargets.setState({ targets: [LOCAL_TARGET], selectedId: 'local', states: { local: { id: 'local', state: 'ready' } } })
  const day = { date: '2026-12-01', totalTokens: 50, inputTokens: 50, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
  const manual = { importedAt: Date.now(), daily: [{ ...day, totalTokens: 20, inputTokens: 20 }] }
  const live = { source: 'ccusage', readAt: Date.now(), timeZone: 'Etc/GMT-8', daily: [
    { ...day, date: '2026-11-18', totalTokens: 20, inputTokens: 20 }, day,
  ] }
  const request = vi.mocked(call)
  useSettingsDialog.setState({ open: true, section: 'general' })
  request.mockResolvedValueOnce({ status: 'loggedIn', email: 'demo@example.test' })
    .mockResolvedValueOnce({ claude: manual }).mockResolvedValueOnce(live)
    .mockResolvedValueOnce(null).mockResolvedValueOnce({ source: 'system' })
    .mockResolvedValueOnce(null).mockResolvedValueOnce({ source: 'missing' })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<SettingsPage />))
    expect(request).not.toHaveBeenCalled()
    const usage = [...host.querySelectorAll<HTMLButtonElement>('nav button')].find((button) => button.textContent === '账户与额度')!
    await act(() => usage.click())
    expect(usage.getAttribute('aria-current')).toBe('page')
    expect(host.querySelector('[aria-label="目标机"]')?.textContent).toBe('本机')
    expect(request).toHaveBeenCalledWith('usageReports.read', { targetId: 'local', agent: 'claude', timeZone: expect.any(String) })
    const history = host.querySelector('[aria-label="目标机历史用量"]')
    expect(host.textContent).toContain('d***@example.test')
    expect(history?.textContent).toContain('来源 ccusage')
    expect(history?.textContent).toContain('读取时间')
    expect(history?.textContent).toContain('统计时区Etc/GMT-8')
    expect(host.textContent).toContain('50tokens')
    expect(request).not.toHaveBeenCalledWith('plugins.status', expect.anything())
    const range = [...history!.querySelectorAll('button')].find((button) => button.textContent === '近 15 天')!
    await act(() => range.click())
    expect(range.getAttribute('aria-pressed')).toBe('true')
    expect(history?.textContent).toContain('近 15 天合计70tokens')
    expect(history?.textContent).toContain('输入 token70')
    expect(history?.querySelector('button[aria-label="11/18 · 20 tokens"]')).not.toBeNull()
    expect(request.mock.calls.filter(([method]) => method === 'usageReports.read')).toHaveLength(1)
    const refresh = [...host.querySelectorAll('button')].find((button) => button.textContent === '刷新用量报表')!
    await act(() => refresh.click())
    expect(request).toHaveBeenCalledWith('usageReports.read', { targetId: 'local', agent: 'claude', refresh: true, timeZone: expect.any(String) })
    expect(host.textContent).toContain('来源 ccusage 导入报表')
    expect(host.textContent).toContain('20tokens')
    expect(host.textContent).not.toContain('建议优先安装 ccusage')
    await act(() => refresh.click())
    expect(request).toHaveBeenCalledWith('plugins.status', { id: 'local', tool: 'ccusage' })
    expect(host.textContent).toContain('建议优先安装 ccusage，查看 Claude 的历史用量')
    expect(host.textContent).toContain('20tokens')
    await act(() => useTargets.setState({ states: {} }))
    expect(host.textContent).not.toContain('建议优先安装 ccusage')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(previousTargets, true)
    useSettings.setState(previousSettings, true)
    useSettingsDialog.setState(previousDialog, true)
    request.mockReset()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('连接分区顶部用开关控制启动时恢复上次目标，与各 SSH 主机的自动连接放在一起', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousSettings = useSettings.getState()
  const previousDialog = useSettingsDialog.getState()
  const previousTargets = useTargets.getState()
  const update = vi.fn(async () => {})
  const settings = previousSettings.settings
  useSettings.setState({ load: async () => {}, update, settings: {
    ...settings, general: { ...settings.general, restoreLastTargetOnStartup: false },
  } })
  useTargets.setState({ loaded: true, targets: [LOCAL_TARGET], states: {} })
  useSettingsDialog.setState({ open: true, section: 'connections' })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<SettingsPage />))
    const toggle = host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="启动时自动连接上次使用的目标"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await act(() => toggle.click())
    expect(update).toHaveBeenCalledWith({ general: { restoreLastTargetOnStartup: true } })
    expect(host.textContent).toContain('在下方列表中勾选该主机的「启动时自动连接」')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettings.setState(previousSettings, true)
    useSettingsDialog.setState(previousDialog, true)
    useTargets.setState(previousTargets, true)
    vi.unstubAllGlobals()
  }
})

it.each([true, false])('关于页默认跟随 Beta 通道 %s，三个开关可独立修改并保存', async (beta) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('qn', { platform: 'win32', updates: { betaDefault: async () => beta } })
  const previousSettings = useSettings.getState()
  const previousDialog = useSettingsDialog.getState()
  useSettings.setState({ load: async () => {} })
  useSettingsDialog.setState({ open: true, section: 'about' })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const navigate = (label: string) => act(() => {
    Array.from(host.querySelectorAll<HTMLButtonElement>('nav button')).find((item) => item.textContent === label)!.click()
  })
  const switches = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[role="switch"]'))
  const values = () => switches().map((button) => button.getAttribute('aria-checked'))
  try {
    await act(() => root.render(<SettingsPage />))
    expect(Array.from(host.querySelectorAll('nav button')).some((item) => item.textContent === '软件更新')).toBe(false)
    expect(switches().map((button) => button.getAttribute('aria-label'))).toEqual(['允许获取 Beta 版', '启动时检查更新', '定期检查更新'])
    expect(host.textContent).toContain('尚未检查更新')
    const options = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[aria-label="检查频率"] button'))
    expect(options().map((button) => button.textContent)).toEqual(['每 6 小时', '每天', '每三天', '每周'])
    expect(options()[0]!.getAttribute('aria-pressed')).toBe('true')
    await act(() => options()[3]!.click())
    expect(values()).toEqual([String(beta), 'true', 'true'])
    await act(() => switches()[0]!.click())
    await act(() => switches()[1]!.click())
    expect(values()).toEqual([String(!beta), 'false', 'true'])
    await act(() => switches()[2]!.click())
    await navigate('通用')
    await navigate('关于')
    expect(values()).toEqual([String(!beta), 'false', 'false'])
    expect(options().every((button) => button.disabled)).toBe(true)
    await act(() => switches()[2]!.click())
    expect(options()[3]!.getAttribute('aria-pressed')).toBe('true')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettings.setState(previousSettings, true)
    useSettingsDialog.setState(previousDialog, true)
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})

it('chooses the reply language separately from the outgoing language', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const previousTargets = useTargets.getState()
  useTargets.setState({ loaded: true, targets: [LOCAL_TARGET], states: { local: { id: 'local', state: 'ready' } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const rpc = vi.mocked(call)
  let saved: Record<string, unknown> = { baseUrl: 'https://example.org/v1', model: 'm', language: 'English', enabled: true, translateReplies: true, replyMode: 'auto',
    canConfigure: true, configured: true, requests: 0, tokens: 0 }
  rpc.mockImplementation(async (_method, params) => {
    const req = params as { method: string; params: object }
    if (req.method === 'translation.configure') saved = { ...saved, ...req.params }
    return saved as never
  })
  const input = () => host.querySelector<HTMLInputElement>('input[aria-label="自定义回复语言"]')
  try {
    await act(() => root.render(<TranslationSection />))
    expect(host.textContent).toContain('更新目标机服务后可选择回复语言。')
    await act(() => root.render(null))
    saved = { ...saved, replyLanguage: 'French' }
    await act(() => root.render(<TranslationSection />))
    expect(input()!.value).toBe('French')
    const enter = async (value: string) => {
      await act(() => {
        input()!.focus()
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), value)
        input()!.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => input()!.blur())
    }
    const calls = rpc.mock.calls.length
    await enter('')
    expect(rpc).toHaveBeenCalledTimes(calls)
    expect(host.textContent).toContain('填写完整的翻译配置后自动生效')
    await enter('German')
    expect(rpc).toHaveBeenLastCalledWith('server.req', expect.objectContaining({ method: 'translation.configure',
      params: expect.objectContaining({ language: 'English', replyLanguage: 'German' }) }))
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.mockReset()
    useTargets.setState(previousTargets, true)
    vi.unstubAllGlobals()
  }
})

it('explains a damaged translation profile and offers to clear it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const previousTargets = useTargets.getState()
  useTargets.setState({ loaded: true, targets: [LOCAL_TARGET], states: { local: { id: 'local', state: 'ready' } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const rpc = vi.mocked(call)
  rpc.mockResolvedValueOnce({ baseUrl: 'https://example.org/v1', model: '', language: 'English', canConfigure: true, configured: false, broken: true, requests: 0, tokens: 0 })
  try {
    await act(() => root.render(<TranslationSection />))
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('节点翻译配置损坏，请重新配置')
    expect(host.textContent).toContain('清除节点翻译配置')
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.mockReset()
    useTargets.setState(previousTargets, true)
    vi.unstubAllGlobals()
  }
})

it('shows translation progress in its action and opens fetched models outside the settings layout', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const previousSettings = useSettings.getState()
  const previousDialog = useSettingsDialog.getState()
  const previousTargets = useTargets.getState()
  useSettings.setState({ load: async () => {} })
  useTargets.setState({
    loaded: true,
    selectedId: 'local',
    targets: [LOCAL_TARGET, { id: 'remote', kind: 'ssh', name: 'Remote', host: 'dev.test', port: 22, username: 'user', auth: { kind: 'agent' } }],
    states: { remote: { id: 'remote', state: 'ready' } },
  })
  useSettingsDialog.setState({ open: true, section: 'translation', targetId: 'remote' })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const find = (label: string) => Array.from(host.querySelectorAll('button')).find(button => button.textContent === label)!
  const profile = { replyMode: 'auto', enabledAgents: ['codex', 'claude', 'pi'], model: 'old', language: 'English', baseUrl: 'https://example.org/v1', enabled: true, hasKey: true,
    canConfigure: true, configured: true }
  const rpc = vi.mocked(call)
  let resolve!: (models: string[]) => void
  const models = new Promise<string[]>(done => { resolve = done })
  let finishFirstWrite!: () => void
  const firstWrite = new Promise<void>(done => { finishFirstWrite = done })
  let configureCalls = 0
  let saved = profile
  rpc.mockImplementation(async (_method, params) => {
    const req = params as { method: string; params?: Partial<typeof profile> }
    if (req.method === 'translation.models') return models as never
    if (req.method === 'translation.configure') {
      if (++configureCalls === 1) await firstWrite
      saved = { ...saved, ...req.params }
    }
    return saved as never
  })
  try {
    await act(() => root.render(<SettingsPage />))
    expect(rpc).toHaveBeenLastCalledWith('server.req', expect.objectContaining({ targetId: 'remote', method: 'translation.read' }))
    expect(host.querySelector<HTMLInputElement>('input[type=password]')?.value).toBe('')
    expect(host.textContent).toContain('暂无用量数据')
    const agents = host.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="适用智能体"] [role="switch"]')
    expect(Array.from(agents, button => button.getAttribute('aria-label'))).toEqual(['Codex 消息翻译', 'Claude 消息翻译', 'Pi 消息翻译'])
    await act(() => agents[1]!.click())
    expect(Array.from(agents, button => button.getAttribute('aria-checked'))).toEqual(['true', 'false', 'true'])
    expect(rpc).toHaveBeenLastCalledWith('server.req', expect.objectContaining({ targetId: 'remote', method: 'translation.configure',
      params: expect.objectContaining({ enabledAgents: ['codex', 'pi'] }) }))
    const titleSwitch = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="标题保持原语言"]')!
    expect(titleSwitch.getAttribute('aria-checked')).toBe('true')
    await act(() => titleSwitch.click())
    expect(titleSwitch.getAttribute('aria-checked')).toBe('false')
    const replySwitch = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="翻译智能体回复"]')!
    expect(replySwitch.getAttribute('aria-checked')).toBe('false')
    await act(() => replySwitch.click())
    expect(replySwitch.getAttribute('aria-checked')).toBe('true')
    expect(host.textContent).toContain('每次回复完成后自动翻译')
    await act(() => find('手动').click())
    expect(host.textContent).toContain('仅翻译这一条')
    expect(configureCalls).toBe(1)
    expect(host.textContent).toContain('正在应用翻译设置…')
    await act(() => finishFirstWrite())
    expect(configureCalls).toBe(2)
    expect(rpc).toHaveBeenLastCalledWith('server.req', expect.objectContaining({ method: 'translation.configure',
      params: expect.objectContaining({ keepTitleLanguage: false, translateReplies: true, replyMode: 'manual', enabledAgents: ['codex', 'pi'] }) }))
    const fetch = find('获取模型')
    await act(() => fetch.click())
    expect(fetch.querySelector('.animate-spin')).toBeTruthy()
    expect(find('测试翻译').querySelector('.animate-spin')).toBeNull()
    expect(host.querySelectorAll('.animate-spin')).toHaveLength(1)
    await act(async () => resolve(['old', 'test-model']))
    const options = document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')
    expect(options).toHaveLength(2)
    expect(host.contains(options[0]!)).toBe(false)
    await act(() => options[1]!.click())
    await act(() => find('手动输入').click())
    expect(host.querySelector<HTMLInputElement>('input[aria-label="翻译模型"]')?.value).toBe('test-model')
    await act(() => host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="消息翻译总开关"]')!.click())
    expect(find('保存')).toBeUndefined()
    expect(rpc).toHaveBeenLastCalledWith('server.req', {
      method: 'translation.configure', targetId: 'remote', params: expect.objectContaining({ enabled: false, model: 'test-model', keepTitleLanguage: false, translateReplies: true, enabledAgents: ['codex', 'pi'] }),
    })
    expect(host.textContent).toContain('翻译设置已生效')

    const input = host.querySelector<HTMLInputElement>('input[aria-label="翻译模型"]')!
    const calls = rpc.mock.calls.length
    const enterModel = (value: string) => act(() => {
      input.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await enterModel('')
    await act(() => input.blur())
    expect(rpc).toHaveBeenCalledTimes(calls)
    expect(host.textContent).toContain('填写完整的翻译配置后自动生效')
    await enterModel('manual-model')
    expect(rpc).toHaveBeenCalledTimes(calls)
    await act(() => input.blur())
    expect(rpc).toHaveBeenLastCalledWith('server.req', expect.objectContaining({ method: 'translation.configure',
      params: expect.objectContaining({ model: 'manual-model', enabled: false }) }))
  } finally {
    await act(() => { finishFirstWrite(); root.unmount() })
    host.remove()
    rpc.mockReset()
    useTargets.setState(previousTargets, true)
    useSettings.setState(previousSettings, true)
    useSettingsDialog.setState(previousDialog, true)
    vi.unstubAllGlobals()
  }
})

it.each([
  { locale: 'zh', button: '测试翻译', status: '测试翻译成功', title: '累计翻译用量', tokens: 420, usage: '0.42 k tokens' },
  { locale: 'en', button: 'Test translation', status: 'Translation test succeeded', title: 'Total translation usage', tokens: 1_240_000, usage: '1.24 M tokens' },
] as const)('localizes translation usage and test feedback in $locale', async ({ locale, button, status, title, tokens, usage }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousLocale = getLocale()
  const previousTargets = useTargets.getState()
  addEnglishMessages(sharedEn)
  addEnglishMessages(featuresEn)
  setLocale(locale)
  useTargets.setState({ loaded: true, targets: [LOCAL_TARGET], states: { local: { id: 'local', state: 'ready' } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const rpc = vi.mocked(call)
  const translation = 'Check the login page, but do not modify the code for now.'
  rpc.mockResolvedValueOnce({ baseUrl: 'https://example.org/v1', model: 'test-model', language: 'English', canConfigure: true,
    requests: 5, tokens, billing: { chargedUsd: 0.0062, goAllowanceUsd: 0.012, unreportedRequests: 2 } }).mockResolvedValueOnce(translation)
  try {
    await act(() => root.render(<TranslationSection />))
    expect(host.textContent).toContain(title)
    expect(host.textContent).toContain(usage)
    expect(host.textContent).not.toMatch(/\$|额度折算|allowance/i)
    const testButton = Array.from(host.querySelectorAll('button')).find(item => item.textContent === button)!
    await act(() => testButton.click())
    expect(host.querySelector('[role="status"]')?.textContent).toBe(`${status}\n${translation}`)
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.mockReset()
    useTargets.setState(previousTargets, true)
    setLocale(previousLocale)
    vi.unstubAllGlobals()
  }
})

it('稍后处理开启后才显示时间选项，可增删改并恢复默认，资源刷新间隔随底栏开关收起', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const previousSettings = useSettings.getState()
  const previousDialog = useSettingsDialog.getState()
  useSettings.setState({ load: async () => {}, update: async (patch) => {
    useSettings.setState((state) => ({ settings: mergeAppSettings(state.settings, patch) }))
  }, settings: defaultAppSettings() })
  useSettingsDialog.setState({ open: true, section: 'general' })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')]
    .find((item) => (item.getAttribute('aria-label') ?? item.textContent) === label)
  const click = (label: string) => act(async () => { button(label)!.click() })
  const type = (value: string) => act(() => {
    const input = host.querySelector<HTMLInputElement>('input[aria-label="时长"]')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const names = () => [...host.querySelectorAll('.qn-later-presets li > span:first-child')].map((item) => item.textContent)
  const saved = () => useSettings.getState().settings.general.laterPresets

  try {
    await act(() => root.render(<SettingsPage />))
    expect(button('展开 · 时间选项')).toBeUndefined()
    await click('稍后处理')
    expect(host.textContent).toContain('1 小时后 · 今晚 20:00 · 明天 09:00')
    await click('展开 · 时间选项')
    expect(names()).toEqual(['1 小时后', '今晚 20:00', '明天 09:00'])

    await click('添加时间选项')
    await type('45')
    expect(button('保存')!.disabled).toBe(false)
    // 60 分钟与已有的 1 小时后相同。
    await type('60')
    expect(button('保存')!.disabled).toBe(true)
    await click('小时后')
    await type('1')
    expect(host.textContent).toContain('已有相同的时间选项')
    expect(button('保存')!.disabled).toBe(true)
    await type('1.5')
    expect(host.textContent).toContain('请输入 1 到 720 的整数')
    await type('3')
    await click('保存')
    expect(names()).toEqual(['1 小时后', '3 小时后', '今晚 20:00', '明天 09:00'])

    await click('编辑时间选项 明天 09:00')
    await click('周一')
    await click('保存')
    expect(saved()?.at(-1)).toEqual({ kind: 'at', day: 'monday', time: '09:00' })
    // Esc 只退出表单，设置页保持打开。
    await click('添加时间选项')
    await act(() => host.querySelector('.qn-later-presets form')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(host.querySelector('.qn-later-presets form')).toBeNull()
    expect(useSettingsDialog.getState().open).toBe(true)
    for (const name of names()) await click(`删除时间选项 ${name}`)
    expect(saved()).toEqual([])
    expect(host.textContent).toContain('没有时间选项')
    await click('恢复默认选项')
    expect(saved()).toBeUndefined()

    await click('外观')
    expect(host.querySelector('[aria-label="资源占用刷新间隔"]')).toBeTruthy()
    await click('底栏资源占用')
    expect(host.querySelector('[aria-label="资源占用刷新间隔"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettings.setState(previousSettings, true)
    useSettingsDialog.setState(previousDialog, true)
    vi.unstubAllGlobals()
  }
})
