// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { LONG_PRESS_MS } from '../sortable'
import { HoldMenuButton } from './HoldMenu'
import { MessageItem } from './MessageItem'
import { MessageLink } from './MessageLink'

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

function chatMenus() {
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
  onTestFinished(async () => {
    await act(() => root.unmount())
    host.remove()
    for (const { name, descriptor } of methods) {
      if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
    }
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
  return { host, root, hold, labels, choose, writeText, onQuote }
}

it('opens chat menus on hold and keeps collapsed steps collapsed', async () => {
  const { host, root, hold, labels, choose, writeText, onQuote } = chatMenus()
  const output = vi.fn(() => 'ok')
  await act(() => root.render(<>
    <MessageItem item={{ kind: 'user', id: 'own', text: 'my words' }} onQuote={onQuote} />
    <MessageItem item={{ kind: 'command', id: 'step', command: 'pnpm test', status: 'completed', get output() { return output() } } as never} onQuote={onQuote} />
  </>))
  expect(output).not.toHaveBeenCalled()

  expect((await hold('.qn-user-bubble')).defaultPrevented).toBe(true)
  expect(document.querySelector<HTMLDialogElement>('dialog[data-action-bar]')?.dataset.placement).toBe('popup')
  expect(labels()).toEqual(['复制文本', '选择', '引用到对话'])
  await choose('选择')
  expect(window.getSelection()?.toString()).toBe('')
  expect(document.querySelector('dialog mark')?.textContent).toBe('my words')
  const end = document.querySelector('[data-edge="end"]')!
  await act(() => end.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })))
  expect(document.querySelector('dialog mark')?.textContent).toBe('my word')
  await choose('全选')
  await choose('引用')
  expect(onQuote).toHaveBeenLastCalledWith('my words')
  expect(document.querySelector('dialog')).toBeNull()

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
})

it('offers just the held code or the whole reply without stealing links, button taps or scrolling', async () => {
  const { host, root, hold, labels, choose, writeText, onQuote } = chatMenus()
  const reply = { kind: 'agent' as const, id: 'reply', streaming: false, text: '提交 `7570d338` [文档](https://example.org)\n\n```sh\ngit status\n```' }
  await act(() => root.render(<MessageItem item={reply} onQuote={onQuote} />))
  const code = host.querySelector('p code')!
  const context = () => new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
  await act(() => {
    touch(code, 'touchstart')
    expect(code.dispatchEvent(context())).toBe(false)
    vi.advanceTimersByTime(LONG_PRESS_MS)
  })
  expect(document.querySelector('dialog[data-action-bar]')).not.toBeNull()
  expect(document.querySelector('dialog .qn-popup-caption')).toBeNull()
  expect(labels()).toEqual(['复制代码', '引用代码', '选择'])
  expect(document.querySelector('dialog')!.dispatchEvent(context())).toBe(false)
  expect(touch(code, 'touchend').defaultPrevented).toBe(true)
  await choose('复制代码')
  expect(writeText).toHaveBeenLastCalledWith('7570d338')
  await hold('pre code')
  await choose('引用代码')
  expect(onQuote).toHaveBeenLastCalledWith('git status')

  await act(() => code.dispatchEvent(context()))
  await choose('选择')
  expect(document.querySelector('dialog mark')?.textContent).toBe('7570d338')
  await choose('复制')
  expect(writeText).toHaveBeenLastCalledWith('7570d338')

  expect((await hold('p')).defaultPrevented).toBe(true)
  expect(labels()).toEqual(['复制', '选择', '引用'])
  const page = (label: string) => act(() => host.querySelector<HTMLButtonElement>(`dialog button[aria-label="${label}"]`)!.click())
  await page('更多操作')
  expect(labels()).toEqual(['复制 Markdown 源文'])
  await page('返回')
  expect(labels()).toEqual(['复制', '选择', '引用'])
  await page('更多操作')
  await choose('复制 Markdown 源文')
  expect(writeText).toHaveBeenLastCalledWith(reply.text)
  for (const selector of ['a', '.qn-code-copy']) {
    expect((await hold(selector)).defaultPrevented).toBe(false)
    expect(document.querySelector('dialog')).toBeNull()
  }
  await act(() => {
    touch(code, 'touchstart')
    expect(touch(code, 'touchmove', 40).defaultPrevented).toBe(false)
    vi.advanceTimersByTime(LONG_PRESS_MS)
    touch(code, 'touchend')
  })
  expect(document.querySelector('dialog')).toBeNull()
})

it('starts at the held paragraph even for repeated passages, then quotes the chosen text', async () => {
  const { host, root, hold, choose, onQuote } = chatMenus()
  const text = '相同内容\n\n测试 **通过**\n\n相同内容\n\n```sh\na\n\nb\n```'
  await act(() => root.render(<MessageItem item={{ kind: 'agent', id: 'p', text, streaming: false }} onQuote={onQuote} />))
  await hold('p:nth-of-type(3)')
  await choose('引用')
  const choices = [...host.querySelectorAll<HTMLButtonElement>('.qn-quote-passage')]
  expect(choices.map(node => node.textContent)).toEqual(['相同内容', '测试 通过', '相同内容', 'a\n\nb'])
  expect(choices[2]!.getAttribute('aria-pressed')).toBe('true')
  await act(() => choices[1]!.click())
  await choose('选择')
  expect(host.querySelector('mark')?.textContent).toBe('测试 通过')
  await choose('引用')
  expect(onQuote).toHaveBeenCalledExactlyOnceWith('测试 通过')
  expect(window.getSelection()?.toString()).toBe('')
})

it('keeps the full passage available for copying and asks to shorten an oversized quote', async () => {
  const { host, root, hold, choose, writeText, onQuote } = chatMenus()
  const text = '字'.repeat(4001)
  await act(() => root.render(<MessageItem item={{ kind: 'agent', id: 'long', text, streaming: false }} onQuote={onQuote} />))
  await hold('.qn-reply-body')
  await choose('引用')
  expect(host.querySelector('dialog [role="status"]')?.textContent).toContain('4000')
  await choose('引用')
  await choose('选择')
  await choose('引用')
  expect(onQuote).not.toHaveBeenCalled()
  await choose('复制')
  expect(writeText).toHaveBeenCalledExactlyOnceWith(text)
})

it('keeps the selected reply text stable as more output arrives', async () => {
  const { host, root, hold, choose, onQuote } = chatMenus()
  const render = (text: string) => act(() => root.render(<MessageItem item={{ kind: 'agent', id: 'reply', text, streaming: true }} onQuote={onQuote} />))
  await render('第一段')
  expect(host.querySelector('.qn-message-actions')).toBeNull()
  await hold('.qn-reply-body')
  await choose('选择')
  await render('第一段和第二段')
  expect(document.querySelector('dialog mark')?.textContent).toBe('第一段')
  await choose('引用')
  expect(onQuote).toHaveBeenLastCalledWith('第一段')
})

it('blocks the system text selection only while a finger is on content with a hold menu', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const blocked = () => host.querySelector('[data-hold-touch]')
  try {
    await act(() => root.render(<>
      <MessageItem item={{ kind: 'user', id: 'own', text: 'my words' }} />
      <MessageItem item={{ kind: 'command', id: 'step', command: 'pnpm test', status: 'completed' } as never} />
      <p>see <MessageLink link={{ kind: 'file', path: '/a.ts', open: () => {} }}><code>a.ts</code></MessageLink></p>
      <div className="row"><p>Office</p><HoldMenuButton row=".row">⋯</HoldMenuButton></div>
    </>))
    for (const [target, held] of [['.qn-sent-text', '.qn-user-bubble'], ['summary span', 'summary'], ['.qn-message-link code', '.qn-message-link'], ['.row p', '.row']]) {
      const element = host.querySelector(target!)!
      const press = () => {
        element.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', isPrimary: true }))
        touch(element, 'touchstart')
      }
      await act(press)
      expect(blocked()).toBe(host.querySelector(held!))
      // Selecting the text around it later must still include it.
      await act(() => { touch(element, 'touchend') })
      expect(blocked()).toBeNull()
      await act(press)
      await act(() => { touch(element, 'touchcancel') })
      expect(blocked()).toBeNull()
    }
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('shows both handles on the original message before release and copies or quotes only the adjusted range', async () => {
  const { host, root, hold, choose, writeText, onQuote } = chatMenus()
  // jsdom 不排版，模拟一行等宽文字。长按点 (80, 20) 落在第二个词。
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value(this: Range) { return [new DOMRect(4 + this.startOffset * 10, 10, (this.endOffset - this.startOffset) * 10, 20)] },
  })
  onTestFinished(() => { Reflect.deleteProperty(Range.prototype, 'getClientRects') })
  await act(() => root.render(<MessageItem item={{ kind: 'agent', id: 'id', streaming: false, text: 'start 7570d338 end' }} onQuote={onQuote} />))
  const paragraph = host.querySelector('p')!
  await act(() => {
    touch(paragraph, 'touchstart')
    vi.advanceTimersByTime(LONG_PRESS_MS)
  })
  const dialog = host.querySelector('dialog[data-action-bar]')!
  expect(dialog.querySelector('.qn-inline-highlight')).toMatchObject({ style: { left: '64px', width: '80px' } })
  expect(dialog.querySelector('mark')).toBeNull()
  expect(window.getSelection()?.toString()).toBe('')
  const handles = dialog.querySelectorAll('.qn-inline-handle')
  expect([...handles].map(button => button.getAttribute('aria-label'))).toEqual(['选区起点', '选区终点'])
  expect(touch(paragraph, 'touchend').defaultPrevented).toBe(true)
  const adjust = (index: number, key: string) => act(() => {
    handles[index]!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  })
  await adjust(0, 'ArrowRight')
  await adjust(1, 'ArrowLeft')
  await choose('引用')
  expect(onQuote).toHaveBeenCalledWith('570d33')
  expect(host.querySelector('dialog')).toBeNull()
  await hold('p')
  await choose('复制')
  expect(writeText).toHaveBeenCalledWith('7570d338')
  expect(paragraph.textContent).toBe('start 7570d338 end')

  await act(() => root.render(<MessageItem item={{ kind: 'agent', id: 'id', streaming: false, text: '1234567 test' }} onQuote={onQuote} />))
  await hold('p')
  expect(host.querySelectorAll('.qn-inline-handle')).toHaveLength(2)
  await choose('复制')
  expect(writeText).toHaveBeenLastCalledWith('test')
})
