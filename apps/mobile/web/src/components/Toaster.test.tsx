// @vitest-environment jsdom
import { addEnglishMessages, setLocale } from '@qn/codex-client'
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import mobile from '../i18n/mobile.en'
import { setGateway } from '../client'
import { useMobilePreferences } from '../mobilePreferences'
import { useApp } from '../store'
import { clearToasts, toast } from '../toast'
import * as clipboard from '../clipboard'
import { Toaster } from './Toaster'
import { Dialog } from './ui'

it('Agent 主动提醒在前台只展示一次，后台返回后逐条查看，Android 锁屏不带标题或内容', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useApp.getState()
  const prefs = useMobilePreferences.getState()
  const calls: unknown[] = []
  vi.stubGlobal('QnNative', {
    request(json: string) {
      const { id, method, params } = JSON.parse(json)
      calls.push({ method, params })
      queueMicrotask(() => window.__qnNativeCallback?.(JSON.stringify({ id, ok: true, result: true })))
      return '{"queued":true}'
    },
  })
  setGateway(null)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const receive = (body: string, name = 'ui.notify', replay = false) => useApp.getState().handleGatewayEvent({
    name: 'server.evt', payload: { targetId: 'local', name, replay, payload: { body, title: '隐私标题' } },
  })
  const close = () => act(() => host.querySelector<HTMLButtonElement>('.qn-note-close')!.click())
  try {
    useMobilePreferences.setState({ chatNotifications: true })
    useApp.setState({ eventsConnected: true, foregroundSince: 0, activeId: 'pc' })
    await act(() => root.render(<Toaster />))
    await act(() => {
      receive('文件', 'ui.open')
      receive('重放', 'ui.notify', true)
      receive('   ')
      receive('前台消息')
    })
    expect(host.textContent).toContain('隐私标题')
    expect(host.textContent).toContain('前台消息')
    expect(calls).toHaveLength(0)
    await close()
    expect(host.textContent).toBe('')
    await act(() => {
      useApp.setState({ foregroundSince: null })
      window.QnNative!.notificationVersion = () => 3
      receive('后台消息 <img>')
      useMobilePreferences.setState({ mutedNotifications: ['reminder'] })
      receive('静音消息')
      useMobilePreferences.setState({ chatNotifications: false, mutedNotifications: [] })
      receive('仅限应用内')
      useApp.setState({ eventsConnected: false })
      receive('断线消息')
    })
    expect(host.textContent).toBe('')
    expect(calls).toEqual([{ method: 'notifications.show', params: { body: '你有一条新提醒', category: 'reminder' } }])
    await act(() => useApp.setState({ foregroundSince: Date.now(), eventsConnected: true }))
    expect(calls.at(-1)).toEqual({ method: 'notifications.cancel', params: { category: 'reminder' } })
    expect(host.textContent).toContain('后台消息 <img>')
    expect(host.querySelector('img')).toBeNull()
    await close()
    expect(host.textContent).toContain('静音消息')
    await close()
    expect(host.textContent).toContain('仅限应用内')
    await close()
    expect(host.textContent).toBe('')
  } finally {
    act(() => root.unmount())
    host.remove()
    setGateway(null)
    useMobilePreferences.setState(prefs, true)
    useApp.setState(initial, true)
    vi.unstubAllGlobals()
  }
})

it('接管全局 notice / error 悬浮显示，到时自动关闭，可点关闭和操作按钮', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const initial = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<Toaster />))
    expect(host.querySelector('.qn-toaster')).toBeNull()

    await act(() => useApp.setState({ notice: '队列已暂停', error: '连接失败' }))
    expect(host.querySelector('[data-tone="warn"]')?.textContent).toContain('队列已暂停')
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('连接失败')
    // notice 是一次性提示，显示后即清空；error 仍保留给页面判断失败状态。
    expect(useApp.getState()).toMatchObject({ notice: null, error: '连接失败' })

    await act(() => vi.advanceTimersByTime(4000))
    expect(host.querySelector('[data-tone="warn"]')).toBeNull()
    expect(host.querySelector('[role="alert"]')).not.toBeNull()
    await act(() => vi.advanceTimersByTime(1000))
    expect(host.querySelector('.qn-toaster')).toBeNull()

    const onAction = vi.fn()
    await act(() => { toast('已断开', { duration: 0, actionLabel: '重连', onAction }) })
    await act(() => host.querySelector<HTMLButtonElement>('.qn-note-action')!.click())
    expect(onAction).toHaveBeenCalledOnce()
    expect(host.querySelector('.qn-toaster')).toBeNull()

    await act(() => { toast('可手动关闭', { duration: 0 }) })
    await act(() => host.querySelector<HTMLButtonElement>('.qn-note-close')!.click())
    expect(host.querySelector('.qn-toaster')).toBeNull()
  } finally {
    act(() => root.unmount())
    host.remove()
    clearToasts()
    useApp.setState(initial, true)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it.each([
  ["lastTurnId 'turn' identifies an in-progress turn", '暂时不能从这里创建分支'],
  ['thread 01a2c65c-a382-7e41-a308-0118fac41407 already has an active writer', '对话被另一个 Codex 进程占用'],
])('错误提示显示说明，点按复制原始错误（%s）', async (raw, summary) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const copy = vi.spyOn(clipboard, 'copyWithFeedback').mockResolvedValue(true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const button = () => host.querySelector<HTMLButtonElement>('[aria-label="复制原始错误"]')
  try {
    await act(() => root.render(<Toaster />))
    await act(() => { toast(raw, { tone: 'error', duration: 0 }) })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(summary)
    expect(host.textContent).not.toContain(raw)
    await act(() => button()!.click())
    expect(copy).toHaveBeenCalledWith(raw, expect.anything())
    await act(() => { clearToasts(); toast('复制失败', { tone: 'error', duration: 0, key: 'clipboard' }) })
    expect(host.querySelector('[role="alert"]')).not.toBeNull()
    expect(button()).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    clearToasts()
    copy.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('英文界面翻译跨进程提示与悬浮提示按钮', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  addEnglishMessages(mobile)
  setLocale('en')
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<Toaster />))
    await act(() => { toast('连接失败', { tone: 'error', duration: 0, actionLabel: '重试', onAction: vi.fn() }) })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Connection failed')
    expect(host.querySelector('.qn-note-action')?.textContent).toBe('Retry')
    expect(host.querySelector('.qn-note-close')?.getAttribute('aria-label')).toBe('Dismiss')
  } finally {
    await act(() => root.unmount())
    host.remove()
    clearToasts()
    setLocale('zh')
    vi.unstubAllGlobals()
  }
})

it('悬浮提示在最上层弹窗内可见，关闭弹窗后回到上一层', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const methods = Object.entries({
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  }).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name)
    Object.defineProperty(HTMLDialogElement.prototype, name, { value, configurable: true })
    return { name, descriptor }
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const initial = useApp.getState()
  function Example() {
    const [outer, setOuter] = useState(false)
    const [inner, setInner] = useState(false)
    return <>
      <button onClick={() => setOuter(true)}>打开外层</button>
      {outer && <Dialog title="外层" onClose={() => setOuter(false)}>
        <button onClick={() => setInner(true)}>打开内层</button>
        {inner && <Dialog title="内层" onClose={() => setInner(false)}><span>内层正文</span></Dialog>}
      </Dialog>}
      <Toaster />
    </>
  }
  const dialog = (name: string) => host.querySelector<HTMLDialogElement>(`dialog[aria-label="${name}"]`)!
  const close = (name: string) => dialog(name).querySelector<HTMLButtonElement>('.qn-header-icon')!.click()
  try {
    useApp.setState({ error: null, notice: null })
    await act(() => root.render(<Example />))
    await act(() => host.querySelector('button')!.click())
    await act(() => dialog('外层').querySelectorAll('button')[1]!.click())
    await act(() => { toast('复制失败', { tone: 'error', duration: 0 }) })
    const feedback = () => host.querySelector('[role="alert"]')
    expect(feedback()?.parentElement?.parentElement).toBe(dialog('内层'))
    await act(() => close('内层'))
    expect(feedback()?.parentElement?.parentElement).toBe(dialog('外层'))
    await act(() => close('外层'))
    expect(feedback()?.closest('dialog')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    clearToasts()
    useApp.setState(initial, true)
    for (const { name, descriptor } of methods) {
      if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
    }
    vi.unstubAllGlobals()
  }
})
