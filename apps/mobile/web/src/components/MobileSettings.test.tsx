// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { readChatFont } from '../chatFont'
import { setGateway } from '../client'
import { useMobileAppearance, useMobilePreferences } from '../mobilePreferences'
import { useApp } from '../store'
import { bindBackgroundConnection } from '../store/desktopConnection'
import { Composer } from './Composer'
import { MobileSettings } from './MobileSettings'

it('常用设置即时应用并保存，对话继承原有字号且选词时不发送', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const systemScheme = Object.assign(new EventTarget(), { matches: true })
  vi.stubGlobal('matchMedia', vi.fn(() => systemScheme))
  const initial = useMobilePreferences.getState()
  const dialog = HTMLDialogElement.prototype
  const originalDialog = Object.getOwnPropertyDescriptors(dialog)
  Object.defineProperties(dialog, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } },
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const send = vi.fn(async () => true)
  const noop = () => {}

  function Harness({ settings }: { settings: boolean }) {
    useMobileAppearance()
    return settings ? <MobileSettings onClose={noop} /> : (
      <Composer draftKey="settings-test" text="待发送" onChangeText={noop} onSend={send}
        annotations={[]} quoteDraft={null} onConfirmQuote={noop} onCancelQuote={noop}
        onUpdateAnnotation={noop} onRemoveAnnotation={noop} onInterrupt={noop}
        running={false} sending={false} canSteer={false} />
    )
  }

  function click(label: string) {
    const button = [...host.querySelectorAll('button')]
      .find((item) => (item.getAttribute('aria-label') ?? item.textContent?.trim()) === label)
    if (!button) throw new Error(`缺少按钮 ${label}`)
    return act(() => button.click())
  }

  // 选项行点开后在弹层里选；选完弹层关闭，行内显示新值。
  async function choose(title: string, option: string) {
    const row = [...host.querySelectorAll('.qn-setting-row')]
      .find((item) => item.querySelector('.qn-setting-title')?.textContent === title)
    if (!(row instanceof HTMLButtonElement)) throw new Error(`缺少设置行 ${title}`)
    await act(() => row.click())
    const options = `[role="radiogroup"][aria-label="${title}"] [role="radio"]`
    const radio = [...document.querySelectorAll(options)].find((item) => item.textContent === option)
    if (!(radio instanceof HTMLButtonElement)) throw new Error(`缺少选项 ${option}`)
    await act(() => radio.click())
    expect(document.querySelector(options)).toBeNull()
    expect(row.querySelector('.qn-setting-value')?.textContent).toBe(option)
  }

  try {
    localStorage.setItem('qn.mobile.chatFontSize', '21')
    await act(() => root.render(<Harness settings />))
    expect(host.querySelector('output')?.textContent).toBe('21 px')
    await click('放大对话字号')
    expect(host.querySelector('output')?.textContent).toBe('22 px')
    expect(readChatFont()).toBe(22)
    // 主题直接铺在设置行里，点一下即生效，不打开弹层。
    const theme = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="主题"] [role="radio"]')]
      .find((item) => item.textContent === label)!
    expect(theme('深色').getAttribute('aria-checked')).toBe('true')
    await act(() => theme('浅色').click())
    expect(theme('浅色').getAttribute('aria-checked')).toBe('true')
    expect(document.querySelector('dialog[aria-label="主题"]')).toBeNull()
    // 默认标准材质；选玻璃后才出现透明度，默认 80%，调到 0 时回到实色。
    const page = document.documentElement
    expect(page.dataset.material).toBe('standard')
    expect(host.querySelector('input[type="range"]')).toBeNull()
    await choose('材质', '玻璃')
    expect(page.dataset.material).toBe('glass')
    expect(page.style.getPropertyValue('--qn-glass-t')).toBe('0.8')
    const slider = host.querySelector<HTMLInputElement>('input[type="range"]')!
    const slide = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, value)
      slider.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await slide('0')
    expect(page.dataset.material).toBe('standard')
    await slide('60')
    expect(page.dataset.material).toBe('glass')
    expect(JSON.parse(localStorage.getItem('qn.mobile.preferences')!)).toMatchObject({ material: 'glass', glassTransparency: 60 })
    await choose('界面动效', '减少动效')
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(document.documentElement.hasAttribute('data-reduce-motion')).toBe(true)

    const followSystem = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="跟随系统深色模式"]')!
    expect(followSystem.getAttribute('aria-checked')).toBe('false')
    await act(() => followSystem.click())
    expect(followSystem.getAttribute('aria-checked')).toBe('true')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(JSON.parse(localStorage.getItem('qn.mobile.preferences') ?? 'null')).toMatchObject({ theme: 'light', followSystemDark: true })
    const changeSystemDark = (matches: boolean) => act(() => {
      systemScheme.matches = matches
      systemScheme.dispatchEvent(new Event('change'))
    })
    await changeSystemDark(false)
    expect(document.documentElement.dataset.theme).toBe('light')
    await changeSystemDark(true)
    expect(document.documentElement.dataset.theme).toBe('dark')
    await act(() => followSystem.click())
    expect(document.documentElement.dataset.theme).toBe('light')

    await choose('每个项目默认显示的对话数', '10')
    await choose('发送按键', '回车发送')
    await choose('Codex 和 Pi 额度自动刷新间隔', '6 小时')
    await choose('终端 GPU 加速', '关')
    await choose('终端草稿回车', '回车发送')
    expect(JSON.parse(localStorage.getItem('qn.mobile.preferences') ?? 'null')).toEqual({
      chatNotifications: false, backgroundWithoutNotifications: false, mutedNotifications: [], theme: 'light', followSystemDark: false, material: 'glass', glassTransparency: 60, reduceMotion: true, sendKey: 'send', runningSendMode: 'queue', imageCompression: 'medium', showViewedImages: true, showInlineHtml: true, showLater: false,
      sessionPreviewCount: 10, chatSidebarWidth: 300, composerHeight: null, codexQuotaRefreshMinutes: 360, terminalGpu: 'off', terminalSendKey: 'send',
    })
    await choose('Codex 和 Pi 额度自动刷新间隔', '5 分钟')
    expect(JSON.parse(localStorage.getItem('qn.mobile.preferences') ?? 'null')).toMatchObject({ codexQuotaRefreshMinutes: 5 })
    await choose('图片压缩', '高（体积最小）')
    expect(JSON.parse(localStorage.getItem('qn.mobile.preferences') ?? 'null')).toMatchObject({ imageCompression: 'high' })
    const viewedImages = [...host.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find((item) => item.textContent?.includes('显示 Agent 查看的图片'))!
    expect(viewedImages.getAttribute('aria-checked')).toBe('true')
    await act(() => viewedImages.click())
    expect(JSON.parse(localStorage.getItem('qn.mobile.preferences') ?? 'null')).toMatchObject({ showViewedImages: false })
    const later = [...host.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find((item) => item.textContent?.includes('稍后处理'))!
    expect(later.getAttribute('aria-checked')).toBe('false')
    await act(() => later.click())
    expect(JSON.parse(localStorage.getItem('qn.mobile.preferences') ?? 'null')).toMatchObject({ showLater: true })
    await click('时间选项1 小时后 · 今晚 20:00 · 明天 09:00')
    await act(() => document.querySelector<HTMLButtonElement>('[aria-label="删除时间选项 今晚 20:00"]')!.click())
    expect(JSON.parse(localStorage.getItem('qn.mobile.preferences') ?? 'null')).toMatchObject({
      laterPresets: [{ kind: 'after', minutes: 60 }, { kind: 'at', day: 'tomorrow', time: '09:00' }],
    })
    await act(() => document.querySelector('.qn-later-presets')!.closest('dialog')!.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click())
    expect(document.querySelector('.qn-later-presets')).toBeNull()
    await act(() => root.render(<Harness settings={false} />))
    const input = host.querySelector('textarea')!
    const enter = (options?: KeyboardEventInit) =>
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options }))
    expect(input.getAttribute('enterkeyhint')).toBe('send')
    await act(() => {
      expect(enter({ shiftKey: true })).toBe(true)
      expect(enter({ isComposing: true })).toBe(true)
      expect(enter({ repeat: true })).toBe(false)
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      expect(enter()).toBe(true)
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    })
    expect(send).not.toHaveBeenCalled()
    await act(() => { expect(enter()).toBe(false) })
    expect(send).toHaveBeenCalledExactlyOnceWith('待发送', [], 'queue')

    await act(() => useMobilePreferences.getState().update({ sendKey: 'newline' }))
    await act(() => {
      expect(enter()).toBe(true)
      expect(enter({ ctrlKey: true })).toBe(false)
    })
    expect(send).toHaveBeenCalledTimes(2)
  } finally {
    await act(() => root.unmount())
    useMobilePreferences.setState(initial)
    localStorage.clear()
    delete document.documentElement.dataset.theme
    document.documentElement.removeAttribute('data-reduce-motion')
    host.remove()
    for (const method of ['showModal', 'close'] as const) {
      if (originalDialog[method]) Object.defineProperty(dialog, method, originalDialog[method])
      else Reflect.deleteProperty(dialog, method)
    }
    vi.unstubAllGlobals()
  }
})

it.each([false, true])('Android 启动和主题回调同步页面与系统栏（先收到回调：%s）', async (pushBeforeReply) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useMobilePreferences.getState()
  const previousCallback = window.__qnNativeCallback
  let themeRequestId: number | undefined
  const setBars = vi.fn()
  const reply = (id: number, result: boolean) => window.__qnNativeCallback?.(JSON.stringify({ id, ok: true, result }))
  vi.stubGlobal('QnNative', {
    request(json: string) {
      const { id, method, params } = JSON.parse(json)
      if (method === 'appearance.systemTheme') themeRequestId = id
      if (method === 'appearance.systemBars') {
        setBars(params.light)
        queueMicrotask(() => reply(id, params.light))
      }
      return '{"queued":true}'
    },
  })
  setGateway(null)
  useMobilePreferences.setState({ theme: 'light', followSystemDark: true })
  const root = createRoot(document.createElement('div'))

  function Harness() {
    useMobileAppearance()
    return null
  }

  try {
    await act(() => root.render(<Harness />))
    expect(themeRequestId).toBeDefined()
    if (pushBeforeReply) await act(() => window.__qnSystemTheme?.(false))
    await act(() => reply(themeRequestId!, pushBeforeReply))
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(setBars).toHaveBeenLastCalledWith(false)

    await act(() => window.__qnSystemTheme?.(true))
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(setBars).toHaveBeenLastCalledWith(true)
    await act(() => window.__qnSystemTheme?.(false))
    await act(() => useMobilePreferences.setState({ theme: 'gray' }))
    expect(document.documentElement.dataset.theme).toBe('dark')
    await act(() => window.__qnSystemTheme?.(true))
    expect(document.documentElement.dataset.theme).toBe('gray')
    expect(setBars).toHaveBeenLastCalledWith(false)
  } finally {
    await act(() => root.unmount())
    setGateway(null)
    if (previousCallback) window.__qnNativeCallback = previousCallback
    else delete window.__qnNativeCallback
    useMobilePreferences.setState(initial)
    delete document.documentElement.dataset.theme
    document.documentElement.removeAttribute('data-reduce-motion')
    vi.unstubAllGlobals()
  }
  expect(window.__qnSystemTheme).toBeUndefined()
})

function stubSettingsDialog() {
  const dialog = HTMLDialogElement.prototype
  const original = Object.getOwnPropertyDescriptors(dialog)
  for (const method of ['showModal', 'close'] as const) {
    Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  }
  return () => {
    for (const method of ['showModal', 'close'] as const) {
      if (original[method]) Object.defineProperty(dialog, method, original[method])
      else Reflect.deleteProperty(dialog, method)
    }
  }
}

it('Android 软件更新可选每三天，关闭定期检查后保留频率', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousCallback = window.__qnNativeCallback
  vi.stubGlobal('QnNative', {
    request(json: string) {
      const { id, method } = JSON.parse(json)
      const result = method === 'updates.status' ? { versionName: '1.0.0' } : false
      queueMicrotask(() => window.__qnNativeCallback?.(JSON.stringify({ id, ok: true, result })))
      return '{"queued":true}'
    },
  })
  setGateway(null)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const restoreDialog = stubSettingsDialog()
  try {
    await act(() => root.render(<MobileSettings onClose={() => {}} />))
    const section = host.querySelector('[aria-label="软件更新"]')!
    const frequency = section.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!
    expect(section.textContent).toContain('尚未检查更新')
    expect(frequency.textContent).toContain('每 6 小时')
    await act(() => frequency.click())
    const choices = Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="检查频率"] [role="radio"]'))
    expect(choices.map((item) => item.textContent)).toEqual(['每 6 小时', '每天', '每三天', '每周'])
    await act(() => choices[2]!.click())
    await act(() => section.querySelector<HTMLButtonElement>('[aria-label="定期检查更新"]')!.click())
    expect(frequency.disabled).toBe(true)
    expect(frequency.textContent).toContain('每三天')
    expect(section.querySelector('[aria-label="启动时检查更新"]')?.getAttribute('aria-checked')).toBe('true')
  } finally {
    await act(() => root.unmount())
    host.remove()
    setGateway(null)
    if (previousCallback) window.__qnNativeCallback = previousCallback
    else delete window.__qnNativeCallback
    restoreDialog()
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})

it('Android 对话通知按本机开关发送，回前台刷新授权状态，关闭后停止提醒', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useMobilePreferences.getState()
  const previousCallback = window.__qnNativeCallback
  const { activeId, backgroundConnectionEnabled } = useApp.getState()
  const requests = vi.fn()
  let allowed = false
  vi.stubGlobal('QnNative', {
    request(json: string) {
      const { id, method, params } = JSON.parse(json)
      requests(method, params)
      const result = method === 'updates.status' ? { versionName: '1.0.0' } : method === 'background.get' || allowed
      queueMicrotask(() => window.__qnNativeCallback?.(JSON.stringify({ id, ok: true, result })))
      return '{"queued":true}'
    },
  })
  setGateway(null)
  useApp.setState({ activeId: 'test-pc' })
  const stopBackground = bindBackgroundConnection(useApp)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const restoreDialog = stubSettingsDialog()
  const send = (id: number) => useApp.getState().handleGatewayEvent({ name: 'codex.recv', payload: {
    targetId: 'local', seq: id, msg: { id, method: 'item/fileChange/requestApproval', params: { threadId: 'chat' } },
  } })
  try {
    await act(() => root.render(<MobileSettings onClose={() => {}} />))
    const toggle = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="是否通知消息"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(requests).toHaveBeenCalledWith('background.connection', { active: true, enabled: false })
    send(1)
    await act(() => toggle.click())
    expect(requests.mock.calls.some(([name]) => name === 'notifications.request')).toBe(true)
    expect(host.textContent).toContain('请在系统设置中允许')
    expect(JSON.parse(localStorage.getItem('qn.mobile.preferences')!).chatNotifications).toBe(true)
    allowed = true
    await act(() => { window.dispatchEvent(new Event('qn-resume')) })
    expect(host.textContent).not.toContain('请在系统设置中允许')
    expect(useApp.getState().backgroundConnectionEnabled).toBe(true)
    expect(requests).toHaveBeenCalledWith('background.connection', { active: true, enabled: true })
    send(2)
    send(2)
    const beforeOff = requests.mock.calls.length
    await act(() => toggle.click())
    expect(requests.mock.calls.slice(beforeOff)).toContainEqual(['background.connection', { active: true, enabled: false }])
    expect(useApp.getState().backgroundConnectionEnabled).toBe(false)
    const background = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="后台保持连接"]')!
    await act(() => background.click())
    expect(useApp.getState().backgroundConnectionEnabled).toBe(true)
    expect(useMobilePreferences.getState().chatNotifications).toBe(false)
    expect(JSON.parse(localStorage.getItem('qn.mobile.preferences')!).backgroundWithoutNotifications).toBe(true)
    send(3)
    expect(requests.mock.calls.filter(([name]) => name === 'notifications.show')).toEqual([
      ['notifications.show', { body: 'Codex 等你审批' }],
    ])
  } finally {
    await act(() => root.unmount())
    host.remove()
    setGateway(null)
    if (previousCallback) window.__qnNativeCallback = previousCallback
    else delete window.__qnNativeCallback
    restoreDialog()
    stopBackground()
    useApp.setState({ activeId, backgroundConnectionEnabled })
    useMobilePreferences.setState(initial)
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})

it.each([3, 4])('通知面板保存分类，后台连接通知与对话通知独立设置（原生桥 v%s）', async (version) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useMobilePreferences.getState()
  const previousCallback = window.__qnNativeCallback
  let allowed = false
  const requests = vi.fn()
  vi.stubGlobal('QnNative', {
    notificationVersion: () => version,
    request(json: string) {
      const { id, method, params } = JSON.parse(json)
      requests(method, params)
      const result = method === 'updates.status' ? { versionName: '1.0.0' } : allowed
      queueMicrotask(() => window.__qnNativeCallback?.(JSON.stringify({ id, ok: true, result })))
      return '{"queued":true}'
    },
  })
  setGateway(null)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const restoreDialog = stubSettingsDialog()
  const row = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button.qn-setting-row')]
    .find((button) => button.querySelector('.qn-setting-title')?.textContent === label)!
  try {
    await act(() => root.render(<MobileSettings onClose={() => {}} />))
    expect(row('通知类型与测试')).toBeUndefined()
    if (version >= 4) {
      await act(() => row('后台连接通知').click())
      expect(requests).toHaveBeenCalledWith('notifications.settings', { channel: 'connection' })
      expect(requests).not.toHaveBeenCalledWith('notifications.request', expect.anything())
    } else expect(row('后台连接通知')).toBeUndefined()
    await act(() => row('是否通知消息').click())
    await act(() => row('通知类型与测试').click())
    expect(row('发送测试通知').disabled).toBe(true)
    await act(() => row('系统通知设置').click())
    expect(requests).toHaveBeenCalledWith('notifications.settings', {})
    allowed = true
    await act(() => { window.dispatchEvent(new Event('qn-notification-focus')) })
    expect(row('发送测试通知').disabled).toBe(false)
    await act(() => row('任务完成').click())
    expect(row('通知类型与测试').textContent).toContain('已开启 4 项')
    expect(row('任务完成').getAttribute('aria-checked')).toBe('false')
    expect(JSON.parse(localStorage.getItem('qn.mobile.preferences')!).mutedNotifications).toEqual(['done'])
    await act(() => row('发送测试通知').click())
    expect(requests).toHaveBeenCalledWith('notifications.show', { category: 'test', body: '测试成功，你可以收到通知了。' })
    allowed = false
    await act(() => row('发送测试通知').click())
    expect(row('发送测试通知').disabled).toBe(true)
    await act(() => row('任务完成').click())
    expect(useMobilePreferences.getState().mutedNotifications).toEqual([])
  } finally {
    await act(() => root.unmount())
    host.remove()
    setGateway(null)
    if (previousCallback) window.__qnNativeCallback = previousCallback
    else delete window.__qnNativeCallback
    restoreDialog()
    useMobilePreferences.setState(initial)
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})
