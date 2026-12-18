// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { AccessModePicker } from './AccessModePicker'

it('三档切换：替我批准立即生效，完全访问需要再次确认', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const dialog = HTMLDialogElement.prototype
  const show = Object.getOwnPropertyDescriptor(dialog, 'showModal')
  const close = Object.getOwnPropertyDescriptor(dialog, 'close')
  Object.defineProperties(dialog, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } },
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  const change = vi.fn()
  const click = (text: string) => {
    const button = [...host.querySelectorAll('button')]
      .find((item) => item.getAttribute('aria-label') === text ||
        (!item.hasAttribute('aria-label') && item.textContent?.startsWith(text)))
    if (!button) throw new Error(`缺少按钮 ${text}`)
    return act(() => button.click())
  }

  try {
    await act(() => root.render(<AccessModePicker agent="codex" mode="inherit" effectiveMode="default" inheritedMode="default" supported disabled={false} onChange={change} />))
    await click('访问模式：请求批准（跟随总控）')
    expect(host.querySelectorAll('dialog button[aria-pressed]')).toHaveLength(3)
    expect(host.querySelector('dialog button[aria-pressed="true"]')?.textContent).toContain('请求批准')
    await click('替我批准')
    expect(change).toHaveBeenCalledWith('auto')
    change.mockClear()

    await click('访问模式：请求批准（跟随总控）')
    await click('完全访问')
    expect(host.querySelector('dialog')?.getAttribute('aria-label')).toBe('启用完全访问？')
    expect(change).not.toHaveBeenCalled()
    await click('取消')
    await click('完全访问')
    await click('启用')
    expect(change).toHaveBeenCalledExactlyOnceWith('fullAccess')

    // 选回与总控相同的档位即恢复跟随总控。
    await act(() => root.render(<AccessModePicker agent="codex" mode="fullAccess" effectiveMode="fullAccess" inheritedMode="default" supported disabled={false} onChange={change} />))
    // 输入框里只显示图标，档位文字通过无障碍标签和弹窗提供。
    expect(host.querySelector('.qn-access-chip')?.textContent).toBe('')
    // 完全访问用警示色盾牌，按钮仍复用工具栏的浅底。
    const chip = host.querySelector('[aria-label="访问模式：完全访问"]')
    expect(chip?.getAttribute('data-tone')).toBe('danger')
    expect(chip?.querySelector('svg.lucide-shield-off')).toBeTruthy()
    change.mockClear()
    await click('访问模式：完全访问')
    await click('请求批准')
    expect(change).toHaveBeenCalledExactlyOnceWith('inherit')

    change.mockClear()
    await act(() => root.render(<AccessModePicker agent="codex" mode="default" effectiveMode="default" inheritedMode="default" supported={false} disabled={false} onChange={change} />))
    expect(host.querySelector('.qn-access-chip svg.lucide-shield')).not.toBeNull()
    expect(host.querySelector('.qn-access-chip')?.textContent).toBe('')
    await click('访问模式：请求批准')
    expect(host.querySelector('dialog')?.textContent).toContain('当前电脑或目标服务版本暂不支持对话权限覆盖。')
    const unsupported = [...host.querySelectorAll<HTMLButtonElement>('button[aria-pressed="false"]:disabled')]
    expect(unsupported).toHaveLength(2)
    await click('替我批准')
    expect(change).not.toHaveBeenCalled()
    await act(() => host.querySelector<HTMLButtonElement>('dialog button[aria-pressed="true"]')?.click())
    expect(change).toHaveBeenCalledExactlyOnceWith('inherit')

    await act(() => root.render(<AccessModePicker agent="pi" mode="inherit" effectiveMode="default" inheritedMode="default" supported={false} disabled={false} onChange={change} />))
    expect(host.querySelector('button')).toBeNull()
  } finally {
    await act(() => root.unmount())
    for (const [name, descriptor] of [['showModal', show], ['close', close]] as const) {
      if (descriptor) Object.defineProperty(dialog, name, descriptor)
      else Reflect.deleteProperty(dialog, name)
    }
    vi.unstubAllGlobals()
  }
})

it('终端只列三档，完全访问需确认，会话未开放或旧端不提供切换', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const dialog = HTMLDialogElement.prototype
  const methods = ['showModal', 'close'] as const
  const descriptors = methods.map((name) => Object.getOwnPropertyDescriptor(dialog, name))
  for (const name of methods) Object.defineProperty(dialog, name, { configurable: true, value: vi.fn() })
  const host = document.createElement('div')
  const root = createRoot(host)
  const onChange = vi.fn()
  const render = (disabled: boolean, supported = true, fullAccessAvailable?: boolean, fullAccessRestart?: boolean) => act(() => root.render(
    <AccessModePicker terminal supported={supported} disabled={disabled} mode="acceptEdits"
      fullAccessAvailable={fullAccessAvailable} fullAccessRestart={fullAccessRestart} onChange={onChange} />,
  ))
  const press = (name: string) => act(() => [...host.querySelectorAll('button')].find((item) =>
    item.getAttribute('aria-label') === name || item.textContent === name)!.click())
  try {
    await render(false)
    await press('权限设置')
    expect(host.querySelector('dialog')?.getAttribute('aria-label')).toBe('访问模式')
    expect([...host.querySelectorAll('dialog button[aria-pressed]')].map((item) => item.getAttribute('aria-label')))
      .toEqual(['请求批准', '替我批准', '完全访问'])
    expect(host.querySelector('[aria-pressed="true"]')).toBeNull()
    expect(host.querySelector('.qn-access-chip')?.getAttribute('aria-description')).toBe('自动接受编辑')
    await press('完全访问')
    expect(host.querySelector('dialog')?.getAttribute('aria-label')).toBe('启用完全访问？')
    expect(onChange).not.toHaveBeenCalled()
    await press('取消')
    await press('完全访问')
    await press('启用')
    expect(onChange).toHaveBeenCalledExactlyOnceWith('fullAccess')
    onChange.mockClear()

    await render(false, true, false, true)
    await press('权限设置')
    await press('完全访问')
    expect(host.querySelector('dialog')?.textContent).toContain('启用会重启当前对话')
    await press('重启并启用')
    expect(onChange).toHaveBeenCalledExactlyOnceWith('fullAccess')
    onChange.mockClear()

    await render(false, true, false)
    await press('权限设置')
    expect(host.querySelector<HTMLButtonElement>('[aria-label="完全访问"]')?.disabled).toBe(true)
    expect(host.querySelector('dialog')?.textContent).toContain('当前 Claude 对话未开放完全访问。')
    await render(true)
    expect(host.querySelector('dialog')).toBeNull()
    await render(false, false)
    await press('权限设置')
    expect(host.querySelectorAll('dialog button[aria-pressed]:disabled')).toHaveLength(3)
    expect(host.querySelector('dialog')?.textContent).toContain('请在终端中切换权限模式')
    expect(onChange).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    methods.forEach((name, index) => {
      const descriptor = descriptors[index]
      if (descriptor) Object.defineProperty(dialog, name, descriptor)
      else Reflect.deleteProperty(dialog, name)
    })
    vi.unstubAllGlobals()
  }
})
