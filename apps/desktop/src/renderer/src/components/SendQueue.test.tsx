// @vitest-environment jsdom
import { act, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { appendImageNote } from '@qn/codex-client'
import { subscribeOpen } from '../features/workspace/openers'
import { pendingSendKey, useCodex } from '../store/codex'
import { SendQueue, newThreadActions } from './SendQueue'
import { SharedTooltip } from './SharedTooltip'

vi.mock('./ui', async (importOriginal) => ({
  ...await importOriginal<typeof import('./ui')>(),
  IconButton: ({ label, size: _size, tooltip: _tooltip, ...props }: ComponentProps<'button'> & {
    label: string
    size?: string
    tooltip?: boolean
  }) => <button type="button" aria-label={label} {...props} />,
}))

it('排队消息用带标签的缩略图打开图片预览，用图标查看附件和技能', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const chat = { targetId: 'remote', agent: 'codex', threadId: 'thread' } as const
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l7sAAAAASUVORK5CYII='
  const secondImage = 'data:image/png;base64,AQ=='
  const notePath = '/tmp/note#1.txt'
  const openFile = vi.fn()
  const stopListening = subscribeOpen(openFile)
  const remove = vi.fn()
  const body = '排队正文 /review 继续 [image.png]'
  const text = appendImageNote(body, ['image.png', 'image-2.png'])
  const previous = useCodex.getState()
  useCodex.setState({ currentTargetId: chat.targetId, currentCwd: '/work', removePendingSend: remove, pendingSends: {
    [pendingSendKey(chat)]: [{ id: 1, text, overrides: {}, input: [
      { type: 'text', text, text_elements: [] },
      { type: 'image', url: image },
      { type: 'mention', name: 'note#1.txt', path: notePath },
      { type: 'image', url: secondImage },
      { type: 'skill', name: 'review', path: '.codex/skills/review/SKILL.md' },
    ] }, { id: 2, text: '', overrides: {}, input: [{ type: 'image', url: image }] },
    { id: 3, text: '/compact', overrides: {}, input: [], compact: true },
    { id: 4, text: '/compact', overrides: {}, input: [{ type: 'text', text: '/compact', text_elements: [] }] }],
  } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const dialogPrototype = HTMLDialogElement.prototype
  const dialogMethods = Object.getOwnPropertyDescriptors(dialogPrototype)
  const showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true })
  const close = vi.fn(function (this: HTMLDialogElement) { this.open = false })
  Object.defineProperties(dialogPrototype, {
    showModal: { configurable: true, value: showModal },
    close: { configurable: true, value: close },
  })
  try {
    await act(() => root.render(<><SharedTooltip /><SendQueue {...chat} running onEdit={() => false} /></>))
    const [row, imageOnly, command, plain] = Array.from(host.querySelectorAll('li'))
    const thumbnail = row!.querySelector<HTMLButtonElement>('[aria-label="查看图片 1"]')!
    const secondThumbnail = row!.querySelector<HTMLButtonElement>('[aria-label="查看图片 2"]')!
    const preview = row?.querySelector<HTMLSpanElement>('span.truncate')
    expect(preview?.textContent).toBe(body)
    expect(preview?.dataset.qnTip).toBe(body)
    expect(thumbnail.textContent).toBe('图片 1')
    expect(thumbnail.querySelector('img')?.getAttribute('src')).toBe(image)
    expect(thumbnail.hasAttribute('title')).toBe(false)
    expect(secondThumbnail.textContent).toBe('图片 2')
    expect(row!.textContent).not.toContain('附图编号')
    expect(imageOnly?.querySelector('button[aria-haspopup="dialog"]')).not.toBeNull()
    expect(imageOnly?.textContent).not.toContain('附件或技能')
    expect(command!.querySelector('code.qn-inline-code')?.textContent).toBe('/compact')
    expect(command!.textContent).toContain('压缩对话')
    expect(command!.querySelectorAll('button')).toHaveLength(1)
    expect(plain!.querySelector('code')).toBeNull()

    await act(() => thumbnail.focus())
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('图片 1 · [image.png]')
    await act(() => secondThumbnail.focus())
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('图片 2 · [image-2.png]')
    await act(() => thumbnail.click())
    expect(showModal).toHaveBeenCalledOnce()
    const dialog = row!.querySelector('dialog[open]')!
    expect(dialog.querySelector('[aria-label="图片位置"]')?.textContent).toBe('1 / 2')
    await act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="下一张图片"]')!.click())
    expect(dialog.querySelector('img')?.getAttribute('src')).toBe(secondImage)
    await act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="关闭图片预览"]')!.click())
    expect(close).toHaveBeenCalledOnce()
    await act(() => imageOnly!.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!.click())
    expect(imageOnly!.querySelector('dialog[open] [aria-label="切换图片"]')).toBeNull()
    await act(() => imageOnly!.querySelector<HTMLButtonElement>('[aria-label="关闭图片预览"]')!.click())
    row!.querySelector<HTMLButtonElement>('[aria-label="打开附件 note#1.txt"]')!.click()
    row!.querySelector<HTMLButtonElement>('[aria-label="查看技能 review"]')!.click()
    expect(openFile.mock.calls).toEqual([
      [{ kind: 'file', targetId: chat.targetId, path: notePath }],
      [{ kind: 'file', targetId: chat.targetId, path: '/work/.codex/skills/review/SKILL.md' }],
    ])
    expect(remove).not.toHaveBeenCalled()
    row!.querySelector<HTMLButtonElement>('[aria-label="移除排队消息"]')!.click()
    expect(remove).toHaveBeenCalledExactlyOnceWith(chat, 1)
  } finally {
    await act(() => root.unmount())
    for (const method of ['showModal', 'close'] as const) {
      if (dialogMethods[method]) Object.defineProperty(dialogPrototype, method, dialogMethods[method])
      else Reflect.deleteProperty(dialogPrototype, method)
    }
    host.remove()
    stopListening()
    useCodex.setState(previous)
    vi.unstubAllGlobals()
  }
})

it('三个 Agent 都可在主区或侧边继续，Claude 与 pi 另有空白侧聊', () => {
  expect(newThreadActions('codex').map(({ mode }) => mode)).toEqual(['start', 'continue', 'side-continue'])
  expect(newThreadActions('claude').map(({ mode }) => mode)).toEqual(['start', 'continue', 'side', 'side-continue'])
  expect(newThreadActions('pi').map(({ mode }) => mode)).toEqual(['start', 'continue', 'side', 'side-continue'])
})

it('发送队列为空时仍保留等待 Claude 确认的引导正文与附件', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useCodex.getState()
  const chat = { targetId: 'remote', agent: 'claude', threadId: 'thread' } as const
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    useCodex.setState({ pendingSends: {}, pendingSteers: {
      [pendingSendKey(chat)]: [{ id: 'steer', text: '补充要求', input: [
        { type: 'mention', name: 'note.txt', path: '/tmp/note.txt' },
      ] }],
    } })
    await act(() => root.render(<SendQueue {...chat} running onEdit={() => false} />))
    const waiting = host.querySelector('[aria-label="等待确认的引导消息"]')!
    expect(waiting.textContent).toContain('补充要求')
    expect(waiting.querySelector('[role="status"]')?.textContent).toBe('引导已发送，等待 Claude 确认读取')
    expect(waiting.querySelector('button[aria-label="打开附件 note.txt"]')).toBeTruthy()
    expect(waiting.querySelector('button[aria-label="移除排队消息"]')).toBeNull()

    await act(() => useCodex.setState({ pendingSteers: {} }))
    expect(host.textContent).toBe('')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(previous)
    vi.unstubAllGlobals()
  }
})

it('从更多菜单选择侧边栏继续，没有已结束轮次时保留消息，取消后焦点返回菜单', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const previous = useCodex.getState()
  const chat = { targetId: 'remote', agent: 'codex', threadId: 'thread' } as const
  const release = vi.fn()
  const holdPendingSend = vi.fn(() => release)
  const sendPendingInNewThread = vi.fn()
  useCodex.setState({ holdPendingSend, sendPendingInNewThread, pendingSends: {
    [pendingSendKey(chat)]: [{ id: 1, text: '接着做', overrides: {}, input: [] }],
  } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<SendQueue {...chat} running allowNewThread onEdit={() => false} />))
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!
    expect(host.querySelector('button[aria-label="新对话继续"]')).toBeNull()
    await act(() => {
      trigger.focus()
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    const actions = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    expect(actions.map((action) => action.textContent)).toEqual(['重新编辑', '新对话开始', '新对话继续', '侧边栏继续'])
    await act(() => actions.at(-1)!.click())
    expect(holdPendingSend).toHaveBeenCalledExactlyOnceWith(chat, 1)
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.querySelector('h2')?.textContent).toBe('侧边栏继续')
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('button')]
    expect(buttons.find((button) => button.textContent === '在侧边栏发送')?.disabled).toBe(true)
    await act(() => buttons.find((button) => button.textContent === '取消')!.click())
    expect(release).toHaveBeenCalledExactlyOnceWith(true)
    expect(sendPendingInNewThread).not.toHaveBeenCalled()
    await act(async () => { await vi.waitFor(() => expect(document.activeElement).toBe(trigger)) })
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(previous)
    vi.unstubAllGlobals()
  }
})
