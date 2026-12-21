// @vitest-environment jsdom
import { addEnglishMessages, setLocale } from '@qn/codex-client'
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import mobile from '../i18n/mobile.en'
import { useApp } from '../store'
import { clearToasts, toast } from '../toast'
import * as clipboard from '../clipboard'
import { Toaster } from './Toaster'
import { Dialog } from './ui'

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

it('错误提示显示说明，点按复制原始错误', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const copy = vi.spyOn(clipboard, 'copyWithFeedback').mockResolvedValue(true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const raw = "lastTurnId 'turn' identifies an in-progress turn"
  const button = () => host.querySelector<HTMLButtonElement>('[aria-label="复制原始错误"]')
  try {
    await act(() => root.render(<Toaster />))
    await act(() => { toast(raw, { tone: 'error', duration: 0 }) })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('暂时不能从这里创建分支')
    expect(host.textContent).not.toContain('lastTurnId')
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
