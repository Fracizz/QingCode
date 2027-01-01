// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LONG_PRESS_MS } from '../sortable'
import { HoldMenuButton } from './HoldMenu'
import { MessageItem } from './MessageItem'

function touch(target: Element, type: string, y = 20) {
  const point = { identifier: 1, clientX: 80, clientY: y }
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(event, { touches: type === 'touchend' ? [] : [point], changedTouches: [point] })
  target.dispatchEvent(event)
  return event
}

it('opens the row menu on hold but leaves the other buttons, taps and scrolls alone', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const onClick = vi.fn()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = (disabled: boolean) => act(() => root.render(<div className="row">
    <p>text</p><button className="other" /><button className="qn-row-trigger" />
    <HoldMenuButton row=".row" disabled={disabled} onClick={onClick}>⋯</HoldMenuButton>
  </div>))
  const press = (selector: string, move?: number) => act(() => {
    const target = host.querySelector(selector)!
    touch(target, 'touchstart')
    if (move) touch(target, 'touchmove', move)
    vi.advanceTimersByTime(LONG_PRESS_MS)
    return touch(target, 'touchend')
  })
  try {
    await render(false)
    await press('.other')
    await press('p', 40)
    await act(() => { touch(host.querySelector('p')!, 'touchstart'); touch(host.querySelector('p')!, 'touchend'); vi.advanceTimersByTime(LONG_PRESS_MS) })
    expect(onClick).not.toHaveBeenCalled()
    await press('p')
    await press('.qn-row-trigger')
    expect(onClick).toHaveBeenCalledTimes(2)
    await render(true)
    await press('p')
    expect(onClick).toHaveBeenCalledTimes(2)
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('opens chat menus on hold and keeps collapsed steps collapsed', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const methods = Object.entries({
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  }).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name)
    Object.defineProperty(HTMLDialogElement.prototype, name, { value, configurable: true })
    return { name, descriptor }
  })
  const onQuote = vi.fn()
  const output = vi.fn(() => 'ok')
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const hold = (selector: string) => act(() => {
    const target = host.querySelector(selector)!
    touch(target, 'touchstart')
    vi.advanceTimersByTime(LONG_PRESS_MS)
    return touch(target, 'touchend')
  })
  const labels = () => [...document.querySelectorAll('dialog[open] .qn-sheet-action')].map((item) => item.textContent)
  const choose = (label: string) => act(async () => [...document.querySelectorAll<HTMLButtonElement>('dialog[open] button')].find((item) => item.textContent === label)!.click())
  try {
    await act(() => root.render(<>
      <MessageItem item={{ kind: 'user', id: 'own', text: 'my words' }} onQuote={onQuote} />
      <MessageItem item={{ kind: 'command', id: 'step', command: 'pnpm test', status: 'completed', get output() { return output() } } as never} onQuote={onQuote} />
    </>))
    expect(output).not.toHaveBeenCalled()

    expect((await hold('.qn-user-bubble')).defaultPrevented).toBe(true)
    expect(document.querySelector('dialog')?.dataset.placement).toBe('popup')
    expect(labels()).toEqual(['复制文本', '选择文字', '引用到对话'])
    await choose('选择文字')
    expect(window.getSelection()?.toString()).toBe('my words')
    // With text selected, holding belongs to the browser.
    expect((await hold('.qn-user-bubble')).defaultPrevented).toBe(false)
    expect(document.querySelector('dialog')).toBeNull()
    await act(() => { window.getSelection()?.removeAllRanges(); document.dispatchEvent(new Event('selectionchange')) })
    expect(host.querySelector('[data-selecting]')).toBeNull()

    expect((await hold('summary span')).defaultPrevented).toBe(true)
    expect(host.querySelector('details')?.open).toBe(false)
    expect(labels()).toEqual(['复制命令', '复制输出', '引用到对话'])
    await choose('复制输出')
    expect(writeText).toHaveBeenLastCalledWith('ok')
    await hold('summary span')
    await choose('引用到对话')
    expect(onQuote).toHaveBeenLastCalledWith('pnpm test')
    await hold('summary span')
    await choose('关闭')
    expect(document.querySelector('dialog')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    for (const { name, descriptor } of methods) {
      if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
    }
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
