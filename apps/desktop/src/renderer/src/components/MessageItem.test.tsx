// @vitest-environment jsdom
import { deleteCharBackward } from '@codemirror/commands'
import { EditorView } from '@codemirror/view'
import { groupTurns, UNFINISHED_TURN_MESSAGE, type ItemView } from '@qn/codex-client'
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useSettings } from '../features/settings/settingsStore'
import { writeDraftClipboard } from '../features/composer/draftClipboard'
import * as attachmentIo from '../lib/attachmentIo'
import { TooltipProvider } from './primitives'
import { subscribeOpen } from '../features/workspace/openers'
import { ChatTranscript } from './ChatTranscript'
import { MessageItem, ToolGroup, TurnProgress, TurnStopped, WorkGroup } from './MessageItem'
import { TurnStartContext } from './TurnElapsed'
import { clearToolImageCache } from './ToolImages'
import { useChatHistory } from './useChatHistory'
import { MessageFileContext } from './useMessageFileContext'
import { serverCall } from '../features/workspace/serverCall'

const renderCodeBlock = vi.hoisted(() => vi.fn())

vi.mock('../features/files', () => ({
  createMarkdownLink: () => ({ children, href }: { children: ReactNode; href?: string }) => <a href={href}>{children}</a>,
  FileChangeActions: () => null, PathText: () => null, qnUrlTransform: (url: string) => url,
}))
vi.mock('../features/workspace/serverCall', () => ({ serverCall: vi.fn(), onServerEvt: vi.fn(() => () => {}) }))
vi.mock('../lib/cn', () => ({ cn: (...classes: unknown[]) => classes.filter(Boolean).join(' ') }))
vi.mock('../store/codex', () => ({ useCodex: () => null }))
vi.mock('./CodeBlock', () => ({
  CodeBlock: ({ code }: { code: string }) => {
    renderCodeBlock(code)
    return null
  },
}))
vi.mock('./MessageActions', () => ({ MessageActions: ({ time }: { time?: ReactNode }) => <div data-actions>{time}</div> }))
vi.mock('./SubagentDetails', () => ({ SubagentDetails: () => null }))
vi.mock('./ui', () => ({
  Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  IconButton: ({ label, children, onClick, 'aria-disabled': disabled }: {
    label: string; children: ReactNode; onClick?: () => void; 'aria-disabled'?: boolean
  }) => (
    <button type="button" aria-label={label} aria-disabled={disabled} onClick={onClick}>{children}</button>
  ),
}))

const toggle = (summary: HTMLElement) => act(async () => {
  summary.click()
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
})

it('only the latest restart card can continue and the pending prompt stays visible', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const onClick = vi.fn()
  const turns = ['old', 'latest'].map((id) => ({
    id, outcome: 'interrupted' as const, itemIds: [id], error: UNFINISHED_TURN_MESSAGE, startedAtMs: null, durationMs: null,
  }))
  const items: ItemView[] = turns.map(({ id }) => ({ kind: 'user', id, text: id }))
  const render = (disabled: boolean) => act(() => root.render(<TooltipProvider>
    <ChatTranscript entries={groupTurns(items, turns, false)} messageKeyPrefix="test:" attentionErrorKey="error-latest"
      continueAction={{ disabled, onClick }} />
  </TooltipProvider>))
  try {
    await render(true)
    const buttons = () => [...host.querySelectorAll('button')].filter((button) => button.textContent === '继续')
    expect(buttons()).toHaveLength(1)
    buttons()[0]!.click()
    expect(onClick).not.toHaveBeenCalled()
    await render(false)
    buttons()[0]!.click()
    expect(onClick).toHaveBeenCalledTimes(1)
    items.push({ kind: 'user', id: 'manual', text: '继续', pending: true })
    await render(true)
    expect(host.querySelector('[data-chat-entry="manual"]')?.textContent).toContain('继续')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('已发送的消息区分引用原文、评论和后续正文，只引用时不显示评论标签', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'review',
      text: '> 检查 `src/a.ts`\n这一行可以简化\n\n> 另一段原文\n\n请一起处理',
    }} />))
    const [annotation, quoteOnly] = host.querySelectorAll('.qn-sent-annotation')
    expect(annotation?.querySelector('figcaption')?.textContent).toBe('引用原文')
    expect(annotation?.querySelector('blockquote')?.textContent).toBe('检查 src/a.ts')
    expect(annotation?.querySelector('blockquote code')?.textContent).toBe('src/a.ts')
    const comment = annotation?.querySelector('figure')?.nextElementSibling
    expect(comment?.querySelector('.qn-sent-label')?.textContent).toBe('评论')
    expect(comment?.querySelector('.qn-sent-response')?.textContent).toBe('这一行可以简化')
    expect(quoteOnly?.querySelector('blockquote')?.textContent).toBe('另一段原文')
    expect(quoteOnly?.querySelector('.qn-sent-comment')).toBeNull()
    expect(quoteOnly?.nextElementSibling?.textContent).toBe('请一起处理')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('Hook 提示默认收成一行，展开后显示全文，警告直接显示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const text = 'UserPromptSubmit says: 召回记忆\nUserPromptSubmit says: 第二条'
  try {
    await act(() => root.render(<MessageItem item={{ kind: 'notice', id: 'hook', tone: 'info', text }} />))
    const summary = host.querySelector('summary')!
    expect(summary.textContent).toBe('Hook 提示 · 召回记忆')
    expect(host.textContent).not.toContain('第二条')
    await toggle(summary)
    expect(host.textContent).toContain('召回记忆\n第二条')
    expect(host.textContent).not.toContain('says:')
    await act(() => root.render(<MessageItem item={{ kind: 'notice', id: 'warn', tone: 'warning', text }} />))
    expect(host.querySelector('summary')).toBeNull()
    expect(host.textContent).toContain('第二条')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('后台任务独立显示状态，展开后按 Markdown 显示完整结果', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(() => root.render(<MessageItem item={{
      kind: 'backgroundTask', id: 'task', status: 'completed', summary: '手机后台提醒', result: '**类型检查通过**',
    }} onEdit={vi.fn()} />))
    const summary = host.querySelector('summary')!
    expect(summary.textContent).toContain('后台任务已完成 · 手机后台提醒')
    expect(host.textContent).not.toContain('类型检查通过')
    await toggle(summary)
    expect(host.querySelector('strong')?.textContent).toBe('类型检查通过')
    expect(host.querySelector('button[aria-label*="编辑"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('对话更新操作回调时复用历史回复的 Markdown，正文变化时重新渲染', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  renderCodeBlock.mockClear()
  const root = createRoot(document.createElement('div'))
  const reply: ItemView = { kind: 'agent', id: 'reply', text: '```text\n历史内容\n```', streaming: false }
  const render = (item: ItemView) => act(() => root.render(
    <MessageItem item={item} onFork={() => () => {}} onEdit={async () => true} />,
  ))
  try {
    await render(reply)
    await render(reply)
    expect(renderCodeBlock.mock.calls).toEqual([['历史内容\n']])
    await render({ ...reply, text: '```text\n更新后的内容\n```' })
    expect(renderCodeBlock.mock.calls).toEqual([['历史内容\n'], ['更新后的内容\n']])
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('用户消息在原文位置显示技能，兼容缺少位置的旧消息', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const render = (text: string, skills?: string[]) => act(() => root.render(
    <MessageItem item={{ kind: 'user', id: 'user', text, skills }} />,
  ))
  const labels = () => [...host.querySelectorAll('code.qn-user-skill')].map((label) => label.textContent)
  const body = () => host.querySelector('.bg-qn-bubble')?.textContent
  try {
    await render('/commit-push all')
    expect(labels()).toEqual(['/commit-push'])
    expect(body()).toBe('/commit-push all')
    await render('检查 /review，再用 /pdf 和 /review 细看', ['pdf', 'review'])
    expect(labels()).toEqual(['/pdf', '/review'])
    expect(body()).toBe('检查 /review，再用 /pdf 和 /review 细看')
    await render('/review /pdf /pdf 检查后用 /review')
    expect(labels()).toEqual(['/pdf', '/review'])
    expect(body()).toBe('/pdf 检查后用 /review')
    await render('继续检查', ['pdf', 'review'])
    expect(labels()).toEqual(['/pdf', '/review'])
    expect(body()).toBe('/pdf /review 继续检查')
    await render('', ['pdf'])
    expect(labels()).toEqual(['/pdf'])
    expect(body()).toBe('/pdf')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it.each([
  { sentAt: new Date(2025, 0, 6, 14, 12, 4).getTime(), clock: '14:12:04' },
  { sentAt: new Date(2025, 0, 6, 0, 2, 3).getTime(), clock: '00:02:03' },
  { sentAt: 1e16, clock: null },
  { sentAt: undefined, clock: null },
])('用户消息显示本地发送时间 $clock', async ({ sentAt, clock }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    const item: ItemView = { kind: 'user', id: 'user', text: '继续检查', sentAt }
    await act(() => root.render(<MessageItem item={item} />))
    expect(host.textContent).toContain(item.text)
    const time = host.querySelector('time')
    expect(time?.textContent ?? null).toBe(clock)
    // 发送时间平时隐藏，悬停或键盘聚焦消息时显出。
    if (time) expect([...time.parentElement!.classList]).toEqual(expect.arrayContaining(['opacity-0', 'focus-within:opacity-100', 'group-hover/msg:opacity-100']))
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('技能标签优先打开发送时的文件，旧记录可从当前项目的技能列表查找', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const opened = vi.fn()
  const stopListening = subscribeOpen(opened)
  const text = '用 /review 和 /pdf 再看 /unknown'
  try {
    await act(() => root.render(<MessageItem
      item={{ kind: 'user', id: 'user', text, skills: ['review', 'pdf', 'unknown'],
        inputExtras: [{ type: 'skill', name: 'review', path: '/remote/old/review/SKILL.md' }] }}
      attachmentContext={{ targetId: 'ssh', cwd: '/remote/project' }}
      availableSkills={[
        { name: 'review', path: '/remote/new/review/SKILL.md' },
        { name: 'pdf', path: '.agents/skills/pdf/SKILL.md' },
      ]} />))
    const body = host.querySelector('.bg-qn-bubble')!
    expect(body.textContent).toBe(text)
    expect(body.querySelector('code.qn-user-skill')?.textContent).toBe('/unknown')
    body.querySelector<HTMLButtonElement>('[aria-label="查看技能 review"]')!.click()
    body.querySelector<HTMLButtonElement>('[aria-label="查看技能 pdf"]')!.click()
    expect(opened.mock.calls).toEqual([
      [{ kind: 'file', targetId: 'ssh', path: '/remote/old/review/SKILL.md' }],
      [{ kind: 'file', targetId: 'ssh', path: '/remote/project/.agents/skills/pdf/SKILL.md' }],
    ])
  } finally {
    await act(() => root.unmount())
    stopListening()
    vi.unstubAllGlobals()
  }
})

it('已发送消息用短标签打开目标机文件和原图，保留完整名称', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const opened = vi.fn()
  const stopListening = subscribeOpen(opened)
  const prototype = HTMLDialogElement.prototype
  const showModal = Object.getOwnPropertyDescriptor(prototype, 'showModal')
  Object.defineProperty(prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
  const file = 'very-long-report-file-name.log'
  const image = 'very-long-screenshot-file-name.png'
  const path = '/remote/uploads/random-prefix.log'
  const src = 'data:image/png;base64,AA=='
  const text = `检查 [${file}] 和 [${image}]，保留 [普通文本]\n\n附图编号（按本条消息中图片的先后顺序）：\n1. [${image}]\n\n附件文件（请按需读取）：\n- ${file}: ${path}`
  try {
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'user', text, images: [src] }}
      attachmentContext={{ targetId: 'ssh', cwd: '/remote/project' }} />))
    const body = host.querySelector('.bg-qn-bubble')!
    const fileLink = body.querySelector<HTMLButtonElement>(`button.qn-user-attachment[data-qn-tip="${file}"]`)!
    const imageLink = body.querySelector<HTMLButtonElement>(`button.qn-user-attachment[data-qn-tip="${image}"]`)!
    expect(fileLink.querySelector('svg.lucide-file-text.qn-reference-icon')).not.toBeNull()
    expect(imageLink.querySelector('svg.lucide-image.qn-reference-icon')).not.toBeNull()
    expect(fileLink.textContent).toMatch(/….*\.log$/)
    expect(imageLink.textContent).toMatch(/….*\.png$/)
    expect(body.textContent).toContain('[普通文本]')
    expect(body.querySelectorAll('.qn-user-attachment')).toHaveLength(2)
    await act(() => fileLink.click())
    expect(opened).toHaveBeenCalledWith({ kind: 'file', targetId: 'ssh', path })
    await act(() => imageLink.click())
    expect(host.querySelector('dialog[open] img')?.getAttribute('src')).toBe(src)
  } finally {
    // jsdom 没有实现 close()，先复位 open，避免卸载时调用。
    host.querySelector('dialog')?.removeAttribute('open')
    await act(() => root.unmount())
    if (showModal) Object.defineProperty(prototype, 'showModal', showModal)
    else Reflect.deleteProperty(prototype, 'showModal')
    stopListening()
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('流式 Markdown 长块保留原文并跳过解析，短块正常格式化', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const onCaughtError = vi.fn()
  const root = createRoot(host, { onCaughtError })
  const text = '**前文**\n\n' + '> '.repeat(6000) + '回复内容'
  const reply: ItemView = { kind: 'agent', id: 'reply', text, streaming: true }
  const render = (item: ItemView) => act(() => root.render(
    <>
      <MessageItem item={{ kind: 'user', id: 'user', text: '继续检查' }} />
      <MessageItem item={item} />
    </>,
  ))
  try {
    await render(reply)
    expect(onCaughtError).not.toHaveBeenCalled()
    expect(host.textContent).toContain('继续检查')
    expect(host.querySelector('strong')?.textContent).toBe('前文')
    expect(host.textContent).toContain('> '.repeat(6000) + '回复内容')

    await render({ ...reply, text: text + '，仍在生成' })
    expect(host.textContent).toContain('仍在生成')
    expect(onCaughtError).not.toHaveBeenCalled()

    await render({ ...reply, text: '**检查完成**', streaming: false })
    expect(host.querySelector('strong')?.textContent).toBe('检查完成')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('编辑消息时保留输入框的选区和焦点，并用修订后的文字发送', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onMessageMouseUp = vi.fn()
  const onEdit = vi.fn().mockResolvedValue(true)
  const item: ItemView = { kind: 'user', id: 'message', text: '五分钟刷一次' }
  try {
    await act(() => root.render(<div onMouseUp={onMessageMouseUp}><MessageItem item={item} onEdit={onEdit} /></div>))
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="编辑消息"]')!.click())
    const area = host.querySelector('textarea')!
    const send = host.querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(send.textContent).toBe('重新发送')
    expect(document.activeElement).toBe(area)
    expect(send.disabled).toBe(false)

    area.setSelectionRange(0, 3)
    area.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }))
    expect(onMessageMouseUp).not.toHaveBeenCalled()
    expect([area.selectionStart, area.selectionEnd]).toEqual([0, 3])

    const focus = vi.spyOn(area, 'focus')
    const enter = (text: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text)
      area.dispatchEvent(new InputEvent('input', { bubbles: true }))
    })
    await enter(' ')
    expect(send.disabled).toBe(true)
    await act(() => area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(onEdit).not.toHaveBeenCalled()
    const text = '十分钟刷一次'
    await enter(text)
    expect(focus).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(area)
    expect(send.disabled).toBe(false)
    await act(() => send.click())
    expect(onEdit).toHaveBeenCalledExactlyOnceWith(text, [{ type: 'text', text, text_elements: [] }])
    expect(host.querySelector('textarea')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it.each([
  { sendKey: 'enter', newline: { shiftKey: true }, send: {} },
  { sendKey: 'ctrlEnter', newline: {}, send: { ctrlKey: true } },
  { sendKey: 'ctrlEnterNewline', newline: { ctrlKey: true }, send: {} },
] as const)('编辑正文遵循 $sendKey 发送快捷键，并保留换行', async ({ sendKey, newline, send }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })
  const { settings } = useSettings.getState()
  useSettings.setState({ settings: { ...settings, general: { ...settings.general, sendKey } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onEdit = vi.fn().mockResolvedValue(true)
  const text = '第一行 第二行'
  const revised = '第一行\n第二行'
  try {
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'message', text }} onEdit={onEdit} />))
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="编辑消息"]')!.click())
    const area = host.querySelector('textarea')!
    const content = host.querySelector('.cm-content')!
    const pressEnter = (options: KeyboardEventInit) => act(() => {
      content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options }))
    })

    await pressEnter({ ...send, isComposing: true })
    await pressEnter({ ...send, repeat: true })
    expect(onEdit).not.toHaveBeenCalled()
    expect(area.value).toBe(text)

    await act(() => area.setSelectionRange(3, 4))
    await pressEnter(newline)
    expect(area.value).toBe(revised)
    expect(onEdit).not.toHaveBeenCalled()
    await pressEnter(send)
    expect(onEdit).toHaveBeenCalledExactlyOnceWith(revised, [{ type: 'text', text: revised, text_elements: [] }])
    expect(host.querySelector('textarea')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettings.setState({ settings })
    if (rangeRects) Object.defineProperty(Range.prototype, 'getClientRects', rangeRects)
    else Reflect.deleteProperty(Range.prototype, 'getClientRects')
    vi.unstubAllGlobals()
  }
})

it('在底部打开编辑时只滚动到表单，消息区更新时保留该位置', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const resizeCallbacks = new Set<() => void>()
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly callback: () => void) { resizeCallbacks.add(callback) }
    observe() {}
    disconnect() { resizeCallbacks.delete(this.callback) }
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const item: ItemView = { kind: 'user', id: 'last', text: '最后一条消息' }
  const scroller = () => host.querySelector<HTMLDivElement>('.qn-chat-selection')!
  const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this instanceof HTMLFormElement ? new DOMRect(0, 520 - scroller().scrollTop, 100, 140) : new DOMRect()
  })
  const resend = vi.fn().mockResolvedValue(true)
  function Conversation({ more = false }: { more?: boolean }) {
    const history = useChatHistory({ chatKey: 'revision', flow: more ? [{ kind: 'item', key: item.id, item }] : [],
      loadEarlierHistory: async () => {} })
    return <div ref={history.scrollRef} onScroll={history.onScroll} className="qn-chat-selection">
      <div ref={history.contentRef}><MessageItem item={item} onEdit={resend} /></div>
    </div>
  }
  const resize = () => resizeCallbacks.forEach((callback) => callback())
  try {
    await act(() => root.render(<Conversation />))
    const scroll = scroller()
    let height = 600
    Object.defineProperties(scroll, { clientHeight: { value: 200 }, scrollHeight: { get: () => height } })
    resize()
    expect(scroll.scrollTop).toBe(400)

    height = 720
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="编辑消息"]')!.click())
    expect(scroll.scrollTop).toBe(468)
    expect(document.activeElement).toBe(host.querySelector('textarea'))
    resize()
    await act(() => root.render(<Conversation more />))
    expect(scroll.scrollTop).toBe(468)

    await act(() => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click())
    expect(resend).toHaveBeenCalledOnce()
  } finally {
    await act(() => root.unmount())
    geometry.mockRestore()
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('没有 onEdit 时不显示编辑按钮', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'plain', text: '不支持修订的 Agent' }} />))
    expect(host.querySelector('[aria-label="编辑消息"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('发送失败的气泡可点「重新发送」，未确认送达不提供', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const retry = vi.fn()
  const item = { kind: 'user', id: 'failed', text: '重发这条', pending: true } as const
  const render = (sendError?: 'failed' | 'unconfirmed') => act(() => root.render(
    <TooltipProvider><MessageItem item={{ ...item, sendError }}
      retryAction={sendError === 'failed' ? { disabled: false, onClick: retry } : undefined} /></TooltipProvider>,
  ))
  const bubble = () => host.querySelector<HTMLElement>('.qn-user-bubble')!
  try {
    await render()
    expect(bubble().hasAttribute('data-send-error')).toBe(false)
    expect(host.querySelector('[role="status"]')?.textContent).toBe('正在发送…')
    await render('failed')
    expect(bubble().dataset.sendError).toBe('failed')
    expect(host.textContent).not.toContain('正在发送…')
    const button = Array.from(host.querySelectorAll('button')).find((node) => node.textContent === '重新发送')
    await act(() => button!.click())
    expect(retry).toHaveBeenCalledOnce()
    expect(host.querySelector('[role="status"]')?.textContent).toBe('发送失败')
    await render('unconfirmed')
    expect(bubble().dataset.sendError).toBe('unconfirmed')
    expect(host.querySelector('[role="status"]')?.textContent).toBe('消息送达未确认')
    expect(host.textContent).not.toContain('正在发送…')
    expect(Array.from(host.querySelectorAll('button')).some((node) => node.textContent === '重新发送')).toBe(false)
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('不改内容也能直接重发原文和附件', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onEdit = vi.fn().mockResolvedValue(true)
  const text = '/review   检查改动\n\n附件文件（请按需读取）：\n- 说明: /project/readme.md'
  const image = { type: 'localImage', path: '/project/screenshot.png' } as const
  try {
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'original', text, inputExtras: [image] }} onEdit={onEdit} />))
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="编辑消息"]')!.click())
    expect(host.querySelector('textarea')?.value).toBe('/review 检查改动')
    await act(() => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click())
    expect(onEdit).toHaveBeenCalledExactlyOnceWith('/review 检查改动', [{ type: 'text', text, text_elements: [] }, image])
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('编辑已发送的消息时可粘贴图片，标签插入光标处，读完才能发送，删掉标签同时移除图片', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ClipboardEvent', class extends Event {
    readonly clipboardData: DataTransfer | null
    constructor(type: string, init: ClipboardEventInit) {
      super(type, init)
      this.clipboardData = init.clipboardData ?? null
    }
  })
  const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })
  const dataUrl = 'data:image/png;base64,cG5n'
  let finish!: () => void
  const readImage = vi.spyOn(attachmentIo, 'readImage')
    .mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ dataUrl, size: 3 }) }))
    .mockResolvedValue({ dataUrl, size: 3 })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onEdit = vi.fn().mockResolvedValue(true)
  const render = (allowed: boolean) => act(() => root.render(<TooltipProvider><MessageItem item={{ kind: 'user', id: 'paste', text: 'fix 按钮' }}
    onEdit={onEdit} revisionScope="paste" imageSupport={{ allowed, reason: allowed ? null : '当前模型不支持图片输入' }} /></TooltipProvider>))
  const area = () => host.querySelector('textarea')!
  const submit = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!
  const paste = (file?: File, data = new Map<string, string>()) => act(async () => {
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { files: file ? [file] : [], getData: (type: string) => data.get(type) ?? '' } })
    host.querySelector('.cm-content')!.dispatchEvent(event)
  })
  const png = () => new File(['png'], 'image.png', { type: 'image/png' })
  try {
    await render(true)
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="编辑消息"]')!.click())
    await act(() => area().setSelectionRange(3, 3))
    await paste(png())
    expect(submit().disabled).toBe(true)
    expect(host.textContent).toContain('正在读取图片…')
    await act(async () => finish())
    expect(area().value).toBe('fix [image.png] 按钮')
    expect(area().selectionStart).toBe('fix [image.png]'.length)
    expect(host.querySelector('[data-composer-reference="[image.png]"]')).not.toBeNull()
    await paste(png())
    expect(area().value).toBe('fix [image.png] [image-2.png] 按钮')
    expect(host.querySelectorAll('[aria-label^="查看图片"]')).toHaveLength(2)
    await act(() => { deleteCharBackward(EditorView.findFromDOM(host.querySelector('.cm-content')!)!) })
    expect(host.querySelectorAll('[aria-label^="查看图片"]')).toHaveLength(1)
    // 从输入框复制的图文，粘贴时一并带回原图，重名标签重新编号。
    const copied = new Map<string, string>()
    writeDraftClipboard({ setData: (type: string, value: string) => copied.set(type, value) } as unknown as DataTransfer,
      'local', '对比 [image.png]', 0, 14, [{ name: 'image.png', file: png() }])
    await paste(undefined, copied)
    expect(area().value).toContain('对比 [image-2.png]')
    expect(host.querySelectorAll('[aria-label^="查看图片"]')).toHaveLength(2)
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="移除 image-2.png"]')!.click())
    expect(area().value).not.toContain('image-2.png')
    expect(host.querySelectorAll('[aria-label^="查看图片"]')).toHaveLength(1)
    // 不支持图片或不是图片时说明原因，正文不变。
    const text = area().value
    await paste(new File(['x'], 'a.txt', { type: 'text/plain' }))
    expect(host.textContent).toContain('a.txt：编辑消息时只能添加图片')
    await render(false)
    await paste(png())
    expect(host.textContent).toContain('当前模型不支持图片输入')
    expect(area().value).toBe(text)
    await act(() => submit().click())
    expect(onEdit).toHaveBeenCalledExactlyOnceWith(text, [{ type: 'text', text, text_elements: [] }, { type: 'image', url: dataUrl }],
      undefined, [expect.objectContaining({ name: 'image.png', dataUrl })])
  } finally {
    await act(() => root.unmount())
    host.remove()
    readImage.mockRestore()
    if (rangeRects) Object.defineProperty(Range.prototype, 'getClientRects', rangeRects)
    else Reflect.deleteProperty(Range.prototype, 'getClientRects')
    vi.unstubAllGlobals()
  }
})

it.each([
  { name: '不改图片时连同原图重发', edit: undefined, text: '[image.png] 看这里', kept: true },
  { name: '移除缩略图后不再发送原图', edit: 'chip', text: '看这里', kept: false },
  { name: '删掉标签后不再发送原图', edit: 'label', text: '看这里', kept: false },
])('编辑带图消息时在编辑框内显示原图，$name', async ({ edit, text, kept }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onEdit = vi.fn().mockResolvedValue(true)
  const url = 'data:image/png;base64,cG5n'
  const image = { type: 'image', url } as const
  try {
    await act(() => root.render(<TooltipProvider><MessageItem item={{ kind: 'user', id: 'with-image', text: '[image.png] 看这里',
      images: [url], inputExtras: [image] }} onEdit={onEdit} /></TooltipProvider>))
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="编辑消息"]')!.click())
    // 缩略图移入编辑框，不在上方重复显示。
    expect(host.querySelectorAll(`img[src="${url}"]`)).toHaveLength(1)
    expect(host.querySelector(`form img[src="${url}"]`)).not.toBeNull()
    expect(host.querySelector('form [data-composer-reference="[image.png]"]')).not.toBeNull()
    if (edit === 'chip') await act(() => host.querySelector<HTMLButtonElement>('[aria-label="移除 image.png"]')!.click())
    if (edit === 'label') {
      const area = host.querySelector('textarea')!
      await act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text)
        area.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    expect(host.querySelectorAll(`img[src="${url}"]`)).toHaveLength(kept ? 1 : 0)
    await act(() => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click())
    const input = { type: 'text', text, text_elements: [] }
    expect(onEdit).toHaveBeenCalledExactlyOnceWith(...(kept ? [text, [input, image]] : [text, [input], [0]]))
  } finally {
    await act(() => root.unmount())
    host.remove()
    if (rangeRects) Object.defineProperty(Range.prototype, 'getClientRects', rangeRects)
    else Reflect.deleteProperty(Range.prototype, 'getClientRects')
    vi.unstubAllGlobals()
  }
})

it('编辑重发在参数原位展示重复技能，删除最后一个标签后移除技能输入', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onEdit = vi.fn().mockResolvedValue(true)
  const name = 'commit-push'
  const marker = `/${name}`
  const text = `${marker} all  拉取代码  ${marker} all  打包`
  const skill = { type: 'skill', name, path: '/work/skills/commit-push/SKILL.md' } as const
  const item: ItemView = { kind: 'user', id: 'original', text, skills: [name], inputExtras: [skill] }
  try {
    await act(() => root.render(<MessageItem item={item} onEdit={onEdit} />))
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="编辑消息"]')!.click())
    const area = host.querySelector('textarea')!
    const content = host.querySelector<HTMLElement>('.cm-content')!
    const view = EditorView.findFromDOM(content)!
    const labels = () => [...content.querySelectorAll('[data-composer-reference]')].map((node) => node.textContent)
    expect(document.activeElement).toBe(content)
    expect(content.querySelector('.cm-line')?.textContent).toBe(text)
    expect(labels()).toEqual([marker, marker])
    await act(() => area.setSelectionRange(marker.length, marker.length))
    await act(() => { deleteCharBackward(view) })
    expect(labels()).toEqual([marker])
    const end = area.value.indexOf(marker) + marker.length
    await act(() => area.setSelectionRange(end, end))
    await act(() => { deleteCharBackward(view) })
    expect(labels()).toEqual([])
    const revised = ' all  拉取代码   all  打包'
    expect(area.value).toBe(revised)
    await act(() => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click())
    expect(onEdit).toHaveBeenCalledExactlyOnceWith(revised, [{ type: 'text', text: revised, text_elements: [] }])
  } finally {
    await act(() => root.unmount())
    host.remove()
    if (rangeRects) Object.defineProperty(Range.prototype, 'getClientRects', rangeRects)
    else Reflect.deleteProperty(Range.prototype, 'getClientRects')
    vi.unstubAllGlobals()
  }
})

it('对话图片可拖动调整预览大小、最大化和用滚轮连续缩放，方向键只在同一条消息内切换', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const images = ['data:image/png;base64,AAAA', 'data:image/webp;base64,BBBB']
  const dialogPrototype = HTMLDialogElement.prototype
  const dialogMethods = Object.getOwnPropertyDescriptors(dialogPrototype)
  let measurePreview: (entries: Pick<ResizeObserverEntry, 'target' | 'contentRect'>[]) => void
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: typeof measurePreview) { measurePreview = callback }
    observe() {}
    disconnect() {}
  })
  Object.defineProperties(dialogPrototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } },
  })
  try {
    await act(() => root.render(<>
      <MessageItem item={{ kind: 'user', id: 'original', text: '[image-2.webp]看看这两张图', images }} />
      <MessageItem item={{ kind: 'agent', id: 'reply', streaming: true,
        text: `![甲](${images[0]})\n\n[![链接图](${images[0]})](https://example.invalid)\n\n![乙](${images[1]})` }} />
    </>))
    const thumbnails = Array.from(host.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]:not(.qn-user-attachment)'))
    expect(thumbnails.slice(0, 2).map((button) => button.textContent)).toEqual(['image.png', 'image-2.webp'])
    expect(thumbnails).toHaveLength(4)
    expect(host.querySelector('.qn-markdown a img')?.getAttribute('alt')).toBe('链接图')
    const reference = host.querySelector<HTMLButtonElement>('.qn-user-attachment[aria-label="预览 image-2.webp"]')!
    expect(reference.hasAttribute('data-qn-tip')).toBe(false)
    await act(() => reference.click())
    const dialog = host.querySelector<HTMLDialogElement>('dialog[open]')!
    const press = (key: string) => act(() => dialog.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })))
    const position = () => dialog.querySelector('[aria-label="图片位置"]')?.textContent
    expect(position()).toBe('2 / 2')
    const second = dialog.querySelector('img')!
    expect(second.getAttribute('src')).toBe(images[1])
    Object.defineProperties(second, { naturalWidth: { value: 690 }, naturalHeight: { value: 104 } })
    await act(() => second.dispatchEvent(new Event('load')))
    expect(dialog.querySelector('header')?.textContent).toContain('690 × 104')
    const panel = dialog.querySelector<HTMLElement>('.qn-image-preview-panel')!
    const panelRect = vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 690, 240))
    await act(() => measurePreview([{ target: dialog, contentRect: new DOMRect(0, 0, 1000, 500) }]))
    const widthHandle = panel.querySelector<HTMLElement>('[aria-label="调整图片预览窗口宽度"]')!
    const heightHandle = panel.querySelector<HTMLElement>('[aria-label="调整图片预览窗口高度"]')!
    const corners = panel.querySelectorAll<HTMLElement>('[data-preview-corner]')
    expect(corners).toHaveLength(4)
    expect(panel.querySelector('.qn-resizer-line, .qn-resizer-grip')).toBeNull()
    const drag = (handle: HTMLElement, dx: number, dy: number) => act(() => {
      Object.assign(handle, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() })
      for (const [type, clientX, clientY] of [['pointerdown', 0, 0], ['pointermove', dx, dy], ['pointerup', dx, dy]] as const) {
        const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY })
        handle.dispatchEvent(Object.assign(event, { pointerId: 1 }))
      }
    })
    await act(() => widthHandle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true })))
    expect(position()).toBe('2 / 2')
    expect(panel.style.getPropertyValue('--qn-preview-panel-width')).toBe('680px')
    await drag(widthHandle, 55, 80)
    expect(panel.style.getPropertyValue('--qn-preview-panel-width')).toBe('800px')
    expect(panel.style.getPropertyValue('--qn-preview-panel-height')).toBe('240px')
    await drag(heightHandle, 80, 400)
    expect(panel.style.getPropertyValue('--qn-preview-panel-width')).toBe('800px')
    expect(panel.style.getPropertyValue('--qn-preview-panel-height')).toBe('500px')
    panelRect.mockReturnValue(new DOMRect(0, 0, 800, 500))
    await drag(corners[0]!, 80, 50)
    expect(panel.style.getPropertyValue('--qn-preview-panel-width')).toBe('640px')
    expect(panel.style.getPropertyValue('--qn-preview-panel-height')).toBe('400px')
    panelRect.mockReturnValue(new DOMRect(0, 0, 640, 400))
    await drag(corners[3]!, 200, 200)
    expect(panel.style.getPropertyValue('--qn-preview-panel-width')).toBe('800px')
    expect(panel.style.getPropertyValue('--qn-preview-panel-height')).toBe('500px')
    await act(() => dialog.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(dialog.open).toBe(true)
    const zoom = () => dialog.querySelector('[aria-label="图片缩放"] output')?.textContent
    const click = (label: string) => act(() => dialog.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click())
    const scroll = async (deltaY: number, ctrlKey = false) => {
      const event = new WheelEvent('wheel', { deltaY, ctrlKey, bubbles: true, cancelable: true })
      // 滚轮缩放按动画帧合并，等一帧让缩放生效。
      await act(async () => {
        second.dispatchEvent(event)
        await new Promise((resolve) => requestAnimationFrame(resolve))
      })
      return event.defaultPrevented
    }
    expect(await scroll(-10)).toBe(true)
    expect(zoom()).toBe('102%')
    expect(await scroll(-90)).toBe(true)
    expect(zoom()).toBe('122%')
    expect(await scroll(100)).toBe(true)
    expect(zoom()).toBe('100%')
    expect(await scroll(-100, true)).toBe(true)
    expect(zoom()).toBe('122%')
    expect(await scroll(100, true)).toBe(true)
    expect(zoom()).toBe('100%')
    await click('放大')
    await click('最大化图片预览窗口')
    expect(panel.hasAttribute('data-expanded')).toBe(true)
    expect(widthHandle.isConnected).toBe(false)
    expect(corners[0]!.isConnected).toBe(false)
    expect(zoom()).toBe('125%')
    await press('ArrowRight')
    expect(position()).toBe('2 / 2')
    await press('ArrowLeft')
    expect(position()).toBe('1 / 2')
    expect(zoom()).toBe('100%')
    expect(panel.hasAttribute('data-expanded')).toBe(true)
    await click('还原图片预览窗口')
    expect(panel.hasAttribute('data-expanded')).toBe(false)
    expect(panel.style.getPropertyValue('--qn-preview-panel-width')).toBe('800px')
    expect(panel.style.getPropertyValue('--qn-preview-panel-height')).toBe('500px')
    await act(() => panel.querySelector('[aria-label="调整图片预览窗口高度"]')!
      .dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
    expect(panel.style.getPropertyValue('--qn-preview-panel-height')).toBe('')
    await act(() => panel.querySelector('[data-preview-corner]')!
      .dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
    expect(panel.style.getPropertyValue('--qn-preview-panel-width')).toBe('')
    expect(dialog.querySelector('img')?.getAttribute('src')).toBe(images[0])
    expect(dialog.querySelector('header')?.textContent).not.toContain('690 × 104')
    await click('关闭图片预览')

    await act(() => thumbnails[2]!.click())
    const replyPreview = host.querySelector('dialog[open]')!
    expect(replyPreview.querySelector('[aria-label="图片位置"]')?.textContent).toBe('1 / 2')
    await act(() => replyPreview.querySelector<HTMLButtonElement>('[aria-label="下一张图片"]')!.click())
    expect(replyPreview.querySelector('img')?.getAttribute('alt')).toBe('乙')
    await act(() => replyPreview.dispatchEvent(new Event('cancel', { cancelable: true })))
    expect(host.querySelector('dialog')).toBeNull()
    expect(host.textContent).toContain('看看这两张图')
  } finally {
    await act(() => root.unmount())
    for (const method of ['showModal', 'close'] as const) {
      if (dialogMethods[method]) Object.defineProperty(dialogPrototype, method, dialogMethods[method])
      else Reflect.deleteProperty(dialogPrototype, method)
    }
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('没有摘要时只显示进行中的思考提示，收到摘要后可以展开', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const reasoning = { kind: 'reasoning', id: 'r', summary: ' \n', streaming: true } as const
  try {
    await act(() => root.render(<MessageItem item={reasoning} />))
    expect(host.textContent).toBe('正在思考…')
    expect(host.querySelector('details')).toBeNull()

    await act(() => root.render(<MessageItem item={{ ...reasoning, streaming: false }} />))
    expect(host.firstElementChild).toBeNull()

    await act(() => root.render(<MessageItem item={{ ...reasoning, streaming: false, summary: '已确认修改位置' }} />))
    const summary = host.querySelector('summary')!
    expect(summary.textContent).toBe('思考过程')
    expect(host.textContent).not.toContain('已确认修改位置')
    await toggle(summary)
    expect(host.textContent).toContain('已确认修改位置')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('处理提示用呼吸星芒，等待时静止，命令组用闪烁的终端图标，停止后显示用时', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const command: ItemView = { kind: 'command', id: 'cmd', command: '测试命令', status: 'inProgress', output: '' }
  const progressIcon = () => host.querySelector('[role="status"]')?.previousElementSibling?.querySelector('svg')
  try {
    await act(() => root.render(<>
      <ToolGroup items={[command]} />
      <TurnProgress />
    </>))
    // 命令组改用终端图标，运行中光标闪烁表示进行中。
    expect(host.querySelector('summary svg .qn-terminal-cursor')).not.toBeNull()
    expect(host.querySelector('summary svg')?.getAttribute('width')).toBe('14')
    expect(progressIcon()?.classList.contains('qn-thinking-indicator')).toBe(true)
    expect(progressIcon()?.querySelectorAll('path.qn-thinking-star')).toHaveLength(1)
    expect(progressIcon()?.querySelectorAll('circle.qn-thinking-spark')).toHaveLength(2)
    expect(progressIcon()?.getAttribute('width')).toBe('14')
    expect(progressIcon()?.hasAttribute('data-paused')).toBe(false)

    await act(() => root.render(<TurnProgress activity="pending" />))
    expect(progressIcon()?.hasAttribute('data-paused')).toBe(true)

    await act(() => root.render(<>
      <ToolGroup items={[{ ...command, status: 'completed' }]} />
      <TurnStopped durationMs={0} />
    </>))
    expect(host.querySelector('.qn-thinking-indicator')).toBeNull()
    expect(host.querySelectorAll('summary > svg:first-child path')).toHaveLength(2)
    expect(host.querySelector('.qn-terminal-cursor')).toBeNull()
    expect(host.querySelector('[role="status"]')?.textContent).toBe('本轮已中断，已用时 0秒')
    await act(() => root.render(<TurnStopped durationMs={null} />))
    expect(host.querySelector('[role="status"]')?.textContent).toBe('本轮已中断')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('工具组的图标只随工具步骤变化，思考开始或结束时组头不变', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const thought = { kind: 'reasoning', id: 'thought', summary: '检查文件' } as const
  const tool = { kind: 'other', id: 'read', type: 'dynamicToolCall', summary: '读取文件' } as const
  const summary = () => host.querySelector('summary')!
  try {
    for (const step of [
      { ...tool, status: 'completed' },
      { kind: 'command', id: 'command', command: 'git diff', output: '', status: 'completed' },
    ] satisfies ItemView[]) {
      const render = (streaming: boolean) => act(() => root.render(<TurnStartContext.Provider value={Date.now() - 5_000}>
        <ToolGroup items={[step, { ...thought, streaming }]} />
      </TurnStartContext.Provider>))
      await render(false)
      const settled = summary().innerHTML
      await render(true)
      expect(summary().innerHTML).toBe(settled)
      expect(summary().querySelector('.qn-terminal-cursor')).toBeNull()
    }

    await act(() => root.render(<ToolGroup items={[
      { ...thought, streaming: false },
      { ...thought, id: 'thought-2', streaming: false },
      { ...tool, status: 'completed' },
      { ...tool, id: 'read-2', status: 'inProgress' },
    ]} />))
    expect(summary().textContent).toBe('思考了 2 次 · 2 个其他步骤')
    expect(summary().querySelector('svg[viewBox="0 0 12 12"]')).not.toBeNull()

    await act(() => root.render(<ToolGroup items={[{ ...thought, streaming: false }, { ...tool, status: 'completed' }]} />))
    expect(summary().querySelector('svg[viewBox="0 0 12 12"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('回复完成时间交给正文下方的操作条，工作摘要不显示时间', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 0, 1, 0, 15))
  const host = document.createElement('div')
  const root = createRoot(host)
  const reply: ItemView = { kind: 'agent', id: 'reply', text: '已完成', streaming: false, completedAtMs: new Date(2025, 11, 31, 23, 58).getTime() }
  try {
    await act(() => root.render(<>
      <WorkGroup durationMs={360_000} entries={[
        { kind: 'item', key: 'step', item: { kind: 'agent', id: 'step', text: '处理中', streaming: false } },
      ]} />
      <MessageItem item={reply} />
    </>))
    expect(host.querySelector('summary')?.textContent).toContain('工作了 6m 0s')
    expect(host.querySelector('summary time')).toBeNull()
    expect(host.querySelectorAll('time')).toHaveLength(1)
    const time = host.querySelector('time')!
    expect(time.textContent).toBe('2025-12-31 23:58:00')
    expect(time.closest('[data-actions]')?.previousElementSibling?.classList.contains('qn-markdown')).toBe(true)
  } finally {
    await act(() => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('切换会话时同名工作组不会沿用旧会话的展开状态或加载新会话的详情', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const render = (chat: string) => act(() => root.render(<ChatTranscript messageKeyPrefix={chat} entries={[
    { kind: 'work', key: 'same-id', durationMs: 1000, entries: [
      { kind: 'item', key: 'notes', item: { kind: 'agent', id: 'notes', text: '**' + chat + '**', streaming: false } },
    ] },
  ]} />))
  try {
    await render('a')
    await toggle(host.querySelector('summary')!)
    expect(host.querySelector('strong')?.textContent).toBe('a')
    await render('b')
    expect(host.querySelector('details')?.open).toBe(false)
    expect(host.querySelector('strong')).toBeNull()
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('折叠工作过程和工具组不会挂载历史详情，展开工具组按批显示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const readOutput = vi.fn(() => '执行结果')
  const items: ItemView[] = Array.from({ length: 61 }, (_, index) => ({
    kind: 'command', id: `cmd-${index}`, command: `测试命令 ${index}`, status: 'completed',
    get output() { return readOutput() },
  }))
  const button = (text: string) => [...host.querySelectorAll('button')].find((entry) => entry.getAttribute('aria-label') === text)!
  try {
    await act(() => root.render(<WorkGroup durationMs={1000} entries={[
      { kind: 'tools', key: 'tools', items },
      { kind: 'item', key: 'notes', item: { kind: 'agent', id: 'notes', text: '**历史说明**', streaming: false } },
    ]} />))
    const workSummary = host.querySelector('summary')!
    expect(host.querySelectorAll('details')).toHaveLength(1)
    expect(host.querySelector('strong')).toBeNull()
    expect(readOutput).not.toHaveBeenCalled()

    await toggle(workSummary)
    expect(host.querySelector('strong')?.textContent).toBe('历史说明')
    expect(host.querySelectorAll('details')).toHaveLength(2)
    expect(readOutput).not.toHaveBeenCalled()

    await toggle(host.querySelectorAll('summary')[1]!)
    expect(host.querySelectorAll('details')).toHaveLength(32)
    expect(readOutput).not.toHaveBeenCalled()
    await toggle(host.querySelectorAll('summary')[2]!)
    expect(host.querySelector('pre')?.textContent).toBe('执行结果')

    await act(() => button('下一批').click())
    expect(host.querySelectorAll('details')).toHaveLength(32)
    expect(host.querySelector('pre')).toBeNull()
    expect(host.querySelectorAll('summary')[2]?.textContent).toContain('测试命令 30')
    await act(() => button('上一批').click())
    expect(host.querySelectorAll('summary')[2]?.textContent).toContain('测试命令 0')

    await toggle(workSummary)
    expect(host.querySelectorAll('details')).toHaveLength(1)
    expect(host.querySelector('strong')).toBeNull()
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('只在改动成功后把拟写入的文件显示为已编辑', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    const renderStatus = (status: string) => act(() => root.render(<MessageItem item={{
      kind: 'fileChange', id: 'change', status, changes: [{ path: 'test.txt', kind: 'add' }],
    }} />))
    await renderStatus('inProgress')
    expect(host.textContent).toContain('文件改动（1），等待结果')
    await renderStatus('failed')
    expect(host.textContent).toContain('文件改动未完成')
    await renderStatus('completed')
    expect(host.textContent).toContain('编辑了 1 个文件')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('只在展开桌面文件改动时读取差异和行数', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const readDiff = vi.fn(() => '@@ -1 +1 @@\n-旧内容\n+新内容')
  try {
    await act(() => root.render(<MessageItem item={{
      kind: 'fileChange', id: 'change', status: 'completed', changes: [
        { path: 'test.txt', kind: 'update', get diff() { return readDiff() } },
      ],
    }} />))
    expect(readDiff).not.toHaveBeenCalled()
    const summary = host.querySelector('summary')!
    await toggle(summary)
    const lines = () => Array.from(host.querySelectorAll('[data-diff-line]'), (line) => line.textContent)
    expect(lines()).toEqual(['-旧内容', '+新内容'])
    expect(host.textContent).toContain('test.txt')
    expect(host.textContent).toContain('−1')
    await toggle(summary)
    expect(lines()).toEqual([])
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('复制用户消息时补回从正文拆出的技能命令，只有图片的消息也能复制', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const copy = () => host.querySelector<HTMLButtonElement>('[aria-label="复制消息"]')
  try {
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'skill', text: '/commit-push all' }} />))
    await act(async () => copy()!.click())
    expect(writeText).toHaveBeenLastCalledWith('/commit-push all')
    await act(() => root.render(<MessageItem key="image" item={{ kind: 'user', id: 'image', text: '', images: ['data:image/png;base64,cA=='] }} />))
    await act(async () => copy()!.click())
    expect(writeText).toHaveBeenLastCalledWith('[image.png]')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('shows translation progress and the translated answer below the original question', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const question = { questionItemId: 'question', question: 'Which nodes?', answer: '都更新' }
  const item = { kind: 'user' as const, id: 'answer', text: '> Which nodes?\n\n都更新', pending: true, answeredQuestions: [question] }
  const answer = () => host.querySelector('.qn-sent-response')?.textContent
  try {
    await act(() => root.render(<TooltipProvider><MessageItem item={{ ...item, translatingSince: Date.now() }} /></TooltipProvider>))
    expect(host.querySelector('[role="status"]')?.textContent).toBe('正在翻译…')
    expect(answer()).toBe('都更新')

    await act(() => root.render(<TooltipProvider><MessageItem item={{ ...item, translation: {
      text: '> Which nodes?\n\nUpdate both', language: 'English', model: 'test', answeredQuestions: [{ ...question, answer: 'Update both' }],
    } }} /></TooltipProvider>))
    expect(answer()).toBe('Update both')
    expect(host.querySelector('blockquote')?.textContent).toBe('Which nodes?')
    const original = host.querySelector<HTMLButtonElement>('button[aria-label="查看原文"]')!
    await act(() => original.click())
    expect(answer()).toBe('都更新')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('shows the translation control before the message echo and copies the selected version', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const original = '请检查这里'
  const translated = 'Please check here'
  const item = { kind: 'user', id: 'message', text: original } as const
  const translation = { text: translated, language: 'English', model: 'test' }
  const onEdit = vi.fn().mockResolvedValue(true)
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  const bubble = () => host.querySelector('.qn-user-bubble')?.textContent
  try {
    await act(() => root.render(<TooltipProvider><MessageItem item={{ ...item, pending: true }} /></TooltipProvider>))
    expect(bubble()).toBe(original)
    expect(button('查看原文')).toBeNull()

    await act(() => root.render(<TooltipProvider>
      <MessageItem item={{ ...item, pending: true, accepted: true, translation }} />
    </TooltipProvider>))
    expect(bubble()).toBe(translated)
    expect(button('复制消息')?.nextElementSibling).toBe(button('查看原文'))
    expect(button('查看原文')?.parentElement?.classList.contains('opacity-0')).toBe(false)
    await act(async () => button('复制消息')!.click())
    expect(writeText).toHaveBeenLastCalledWith(translated)
    await act(() => button('查看原文')!.click())
    expect(bubble()).toBe(original)
    await act(() => root.render(<TooltipProvider>
      <MessageItem item={{ ...item, translation }} onEdit={onEdit} />
    </TooltipProvider>))
    expect(bubble()).toBe(original)
    await act(async () => button('已复制')!.click())
    expect(writeText).toHaveBeenLastCalledWith(original)
    await act(() => button('查看译文')!.click())
    expect(bubble()).toBe(translated)
    await act(() => button('编辑消息')!.click())
    expect(host.querySelector('textarea')?.value).toBe(original)
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('展开一轮后可打开步骤时间线，按开始时间列出各步并标出失败', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const command = { kind: 'command', id: 'c', command: 'pnpm test', output: '', status: 'completed', exitCode: 1 } as const
  const read = { kind: 'other', id: 'r', type: 'dynamicToolCall', summary: 'Read', status: 'completed', durationMs: 5000,
    toolDetails: { name: 'Read', result: '', target: 'src/a.ts' } } as const
  const timeline = { totalMs: 20_000, steps: [
    { item: read, kind: 'tool' as const, startMs: 0, endMs: 5000 }, { item: command, kind: 'command' as const, startMs: 10_000, endMs: 20_000 },
  ] }
  const time = { thinking: 5000, command: 10_000, tool: 5000, subagent: 0 }
  const button = () => [...host.querySelectorAll('button')].find((item) => /时间线/.test(item.textContent ?? ''))
  try {
    await act(() => root.render(<WorkGroup durationMs={20_000} time={time} timeline={timeline} entries={[]} />))
    await toggle(host.querySelector('summary')!)
    expect(button()?.textContent).toBe('步骤时间线')
    expect(host.querySelector('[data-work-step]')).toBeNull()
    await act(() => button()!.click())
    const rows = [...host.querySelectorAll<HTMLElement>('[data-work-step]')]
    expect(rows.map((row) => row.textContent)).toEqual(['Read src/a.ts5.0s', 'pnpm test10s'])
    expect(rows[1]!.querySelector('[aria-label="失败"]')).not.toBeNull()
    const bar = rows[1]!.querySelector<HTMLElement>('[style]')!
    expect([bar.style.left, bar.style.width]).toEqual(['50%', '50%'])
    await act(() => button()!.click())
    expect(host.querySelector('[data-work-step]')).toBeNull()

    // 有步骤缺少开始时间时只显示用时构成。
    await act(() => root.render(<WorkGroup durationMs={20_000} time={time} entries={[]} />))
    expect(button()).toBeUndefined()
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('shows a context compaction with its token counts and distinguishes progress and failure', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const base = { kind: 'other', id: 'compact', type: 'contextCompaction', compaction: { before: 381_518, after: 33_676 } } as const
  const row = async (summary: string, status: string) => {
    await act(() => root.render(<MessageItem item={{ ...base, summary, status }} />))
    const element = host.querySelector('[role="status"]')
    return [element?.textContent, !!element?.querySelector('.lucide-chevrons-down-up')]
  }
  try {
    expect(await row('上下文已压缩', 'completed')).toEqual(['上下文已压缩(382K → 33.7K token)', true])
    expect(await row('正在压缩对话…', 'inProgress')).toEqual(['正在压缩对话…', false])
    expect(await row('对话压缩失败', 'failed')).toEqual(['对话压缩失败', false])
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('工具组收起时列出查看过的图片，单个步骤的图片排在行下方，读取失败保留文件名', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  clearToolImageCache()
  vi.mocked(serverCall).mockReset().mockImplementation(async (_target, _method, params) => {
    if ((params as { path: string }).path.endsWith('gone.png')) throw new Error('not found')
    return { encoding: 'base64', content: 'AA==', truncated: false } as never
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  const read = (id: string, target: string) => ({ kind: 'other', id, type: 'dynamicToolCall', summary: 'Read', status: 'completed',
    toolDetails: { name: 'Read', result: '', target } }) as const
  const shot: ItemView = { kind: 'other', id: 's', type: 'mcpToolCall', summary: 'shot', status: 'completed',
    toolDetails: { name: 'browser · shot', result: '', args: [['fullPage', 'true']], images: ['data:image/png;base64,BB=='], omittedImages: 2 } }
  const show = (node: ReactNode) => act(() => root.render(
    <MessageFileContext.Provider value={{ targetId: 'local', cwd: '/repo' }}>{node}</MessageFileContext.Provider>))
  try {
    await show(<ToolGroup items={[read('a', '/repo/a.png'), read('a2', '/repo/a.png'), read('b', 'src/a.ts'), read('c', '/tmp/gone.png'), shot]} />)
    const strip = host.querySelector('[data-tool-images]')!
    expect([...strip.querySelectorAll('img')].map((image) => image.getAttribute('src'))).toEqual(['data:image/png;base64,AA==', 'data:image/png;base64,BB=='])
    expect(strip.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('gone.png（图片加载失败）')
    expect(serverCall).toHaveBeenCalledWith('local', 'fs.read', { path: '/repo/a.png', encoding: 'base64' })
    expect(serverCall).toHaveBeenCalledTimes(2)

    await show(<MessageItem item={shot} />)
    expect(host.querySelectorAll('[data-tool-images] img')).toHaveLength(1)
    await toggle(host.querySelector('summary')!)
    expect(host.querySelector('dl')?.textContent).toBe('fullPagetrue')
    expect(host.textContent).toContain('2 张图片超过大小或数量上限，未显示')
    expect(host.querySelector('pre')).toBeNull()
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('关闭显示查看的图片后不再读取，生成的图片仍显示；超过 8 张时可全部展开', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  clearToolImageCache()
  vi.mocked(serverCall).mockReset().mockResolvedValue({ encoding: 'base64', content: 'AA==', truncated: false } as never)
  const { settings } = useSettings.getState()
  const setShown = (showViewedImages: boolean) => useSettings.setState({ settings: { ...settings, general: { ...settings.general, showViewedImages } } })
  const host = document.createElement('div')
  const root = createRoot(host)
  const step = (id: string, type: string, toolDetails: object): ItemView => ({ kind: 'other', id, type, summary: '', status: 'completed',
    toolDetails: { name: 'read', result: '', ...toolDetails } })
  const reads = Array.from({ length: 10 }, (_, index) => step(`r${index}`, 'dynamicToolCall', { target: `/repo/${index}.png` }))
  const generated = step('g', 'imageGeneration', { images: ['data:image/png;base64,GG=='] })
  const images = () => [...host.querySelectorAll('[data-tool-images] img')].map((image) => image.getAttribute('src'))
  const more = () => host.querySelector<HTMLButtonElement>('[data-tool-images] button[aria-expanded]')
  const show = (items: ItemView[]) => act(() => root.render(
    <MessageFileContext.Provider value={{ targetId: 'local', cwd: '/repo' }}><ToolGroup items={items} /></MessageFileContext.Provider>))
  try {
    setShown(false)
    await show([...reads, generated])
    expect(images()).toEqual(['data:image/png;base64,GG=='])
    expect(serverCall).not.toHaveBeenCalled()

    await act(() => setShown(true))
    expect(images()).toHaveLength(8)
    expect(more()?.textContent).toBe('另有 3 张图片')
    await act(() => more()!.click())
    expect(images()).toHaveLength(11)
    await act(() => more()!.click())
    expect(images()).toHaveLength(8)
  } finally {
    useSettings.setState({ settings })
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
