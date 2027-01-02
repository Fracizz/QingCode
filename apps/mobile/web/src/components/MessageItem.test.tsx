// @vitest-environment jsdom
import { replyQuote, type ItemView } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { expect, it, vi } from 'vitest'
import { clearToasts, useToasts } from '../toast'
import { useMobilePreferences } from '../mobilePreferences'
import { FileActionsContext, isLongUserText, MessageItem, ToolGroup, WorkGroup } from './MessageItem'
import { Markdown, SandboxImageLoaderContext } from './MessageMarkdown'

const toggle = (summary: HTMLElement) => act(async () => {
  summary.click()
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
})

it.each([true, false])('places reply translation status below the original text (actions = %s)', async showActions => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const item = { kind: 'agent', id: 'answer', text: 'Done', streaming: false } as const
  const status = () => host.querySelector('[role="status"]')
  try {
    await act(() => root.render(<MessageItem item={{ ...item, translationStatus: 'pending' }} showActions={showActions} />))
    const footer = showActions ? status()?.closest('.qn-message-actions') : status()
    expect(footer?.previousElementSibling?.textContent).toBe('Done')
    expect(status()?.textContent).toBe('正在翻译…')

    await act(() => root.render(<MessageItem item={{ ...item, translationStatus: 'failed' }} showActions={showActions} />))
    expect(status()?.textContent).toBe('翻译失败，已显示原文')
    expect(host.querySelector('.qn-markdown')?.textContent).toBe('Done')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('switches a translated asynchronous answer inline without changing the question', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const question = { questionItemId: 'question', question: 'Which nodes?', answer: '都更新' }
  const answer = () => host.querySelector('.qn-sent-response')?.textContent
  try {
    await act(() => root.render(<MessageItem item={{
      kind: 'user', id: 'answer', text: '> Which nodes?\n\n都更新', pending: true, answeredQuestions: [question],
      translation: { text: '> Which nodes?\n\nUpdate both', language: 'English', model: 'test',
        answeredQuestions: [{ ...question, answer: 'Update both' }] },
    }} />))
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

it('switches a translated bubble before the agent echo while preserving the quote and image', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const host = document.createElement('div')
  const root = createRoot(host)
  const original = '> Existing context\n\n查看 [image.png]'
  const translated = '> Existing context\n\nReview [image.png]'
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  const bubble = () => host.querySelector('.qn-user-bubble')?.textContent
  try {
    await act(() => root.render(<MessageItem item={{
      kind: 'user', id: 'message', text: original, pending: true, images: ['data:image/png;base64,cA=='],
      translation: { text: translated, language: 'English', model: 'test' },
    }} />))
    expect(bubble()).toContain('Review')
    expect(host.querySelector('blockquote')?.textContent).toBe('Existing context')
    expect(button('查看图片：image.png')).toBeTruthy()
    expect(button('复制消息')?.nextElementSibling).toBe(button('查看原文'))
    await act(async () => button('复制消息')!.click())
    expect(writeText).toHaveBeenLastCalledWith(translated)

    await act(() => button('查看原文')!.click())
    expect(bubble()).toContain('查看')
    expect(host.querySelector('blockquote')?.textContent).toBe('Existing context')
    expect(button('查看图片：image.png')).toBeTruthy()
    expect(host.querySelector('dialog')).toBeNull()
    await act(async () => button('已复制')!.click())
    expect(writeText).toHaveBeenLastCalledWith(original)
    await act(() => button('查看译文')!.click())
    expect(bubble()).toContain('Review')
  } finally {
    await act(() => root.unmount())
    clearToasts()
    vi.unstubAllGlobals()
  }
})

it('长回复等待 Worker 时保留原文，完成后按整篇恢复引用链接和表格', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const requests: Array<() => void> = []
  class MarkdownWorker {
    onmessage?: (event: { data: unknown }) => void
    postMessage({ id, text }: { id: number; text: string }) {
      requests.push(() => {
        ReactMarkdown({ children: text, remarkPlugins: [remarkGfm], rehypePlugins: [() => (tree) => {
          this.onmessage?.({ data: { id, tree: JSON.stringify(tree.children) } })
          return { ...tree, children: [] }
        }] })
      })
    }
  }
  vi.stubGlobal('Worker', MarkdownWorker)
  const host = document.createElement('div')
  const root = createRoot(host)
  const list = '1. **带格式的列表**\n'.repeat(500)
  const text = '**前文**\n\n[参考][link]\n\n' + list +
    '\n| 列 |\n| --- |\n| 内容 |\n\n[link]: https://example.invalid'
  try {
    await act(() => root.render(<Markdown text={text} streaming />))
    expect(host.querySelector('strong')?.textContent).toBe('前文')
    expect(host.querySelector('ol')).toBeNull()
    expect(host.textContent).toContain(list.trimEnd())
    await act(() => root.render(<Markdown text={text} streaming={false} />))
    expect(host.querySelector('a')).toBeNull()
    expect(requests).toHaveLength(1)
    await act(() => requests[0]!())
    expect(host.querySelector('a')?.getAttribute('href')).toBe('https://example.invalid')
    expect(host.querySelectorAll('ol > li')).toHaveLength(500)
    expect(host.querySelector('table td')?.textContent).toBe('内容')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('流式长回复的独立段落完成后复用节点并启用行内文件路径', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const actions = { cwd: '/repo', openFile: vi.fn(), openDiff: vi.fn() }
  const text = '文件变更在 `src/a.ts:42`。\n\n' + '普通段落 **内容**。\n\n'.repeat(600)
  const render = (streaming: boolean) => act(() => root.render(
    <FileActionsContext.Provider value={actions}><Markdown text={text} streaming={streaming} /></FileActionsContext.Provider>,
  ))
  try {
    await render(true)
    const paragraph = host.querySelector('p')
    expect(paragraph?.querySelector('[role="link"]')).toBeNull()
    await render(false)
    expect(host.querySelector('p')).toBe(paragraph)
    expect(paragraph?.querySelector('[role="link"]')?.textContent).toBe('src/a.ts:42')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('手机版长按链接可复制路径，并可在新标签页打开网页', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const url = 'https://example.com/docs?q=one%20two#start'
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  const copy = vi.fn<(command: string, value: string | undefined, dialog: Element | null) => boolean>(() => true)
  // 局域网 HTTP 网页无异步剪贴板权限，回退时对话框需要已经关闭。
  Object.defineProperty(document, 'execCommand', { configurable: true, value: (command: string) =>
    copy(command, document.querySelector('textarea')?.value, document.querySelector('dialog[open]')) })
  const dialogMethods = Object.entries({
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  }).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name)
    Object.defineProperty(HTMLDialogElement.prototype, name, { value, configurable: true })
    return { name, descriptor }
  })
  const action = (label: string) => [...document.querySelectorAll('dialog[open] button')].find((button) => button.textContent === label) as HTMLButtonElement
  const press = (element: Element, type: string, clientX = 0) => {
    element.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'touch', isPrimary: true, clientX }))
  }
  const actions = { cwd: '/repo', openFile: vi.fn(), openDiff: vi.fn(), downloadSandbox: vi.fn() }
  try {
    await act(() => root.render(<FileActionsContext.Provider value={actions}>
      <Markdown text={`[文档](${url}) · [文件](./src/a.ts#L42) · [报告](sandbox:/mnt/data/test.md) · [附件](sandbox:/mnt/data/test.zip)`} streaming={false} />
    </FileActionsContext.Provider>))
    const file = host.querySelector<HTMLElement>('[role="link"]')!
    await act(() => {
      press(file, 'pointerdown')
      press(file, 'pointermove', 20)
      vi.advanceTimersByTime(500)
    })
    expect(document.querySelector('dialog')).toBeNull()
    await act(() => {
      press(file, 'pointerdown')
      vi.advanceTimersByTime(500)
    })
    await act(() => {
      press(file, 'pointerup')
      press(document.querySelector('dialog[open]')!, 'click')
      press(action('复制路径'), 'click')
    })
    expect(copy).not.toHaveBeenCalled()
    await act(() => {
      press(action('复制路径'), 'pointerdown')
      press(action('复制路径'), 'click')
    })
    expect(copy).toHaveBeenCalledExactlyOnceWith('copy', '/repo/src/a.ts', null)
    expect(actions.openFile).not.toHaveBeenCalled()
    await act(() => file.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })))
    expect(actions.openFile).not.toHaveBeenCalled()
    await act(() => file.click())
    expect(actions.openFile).toHaveBeenCalledExactlyOnceWith({ path: '/repo/src/a.ts', line: 42 })
    await act(() => file.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    await act(() => action('复制引用').click())
    expect(copy).toHaveBeenLastCalledWith('copy', './src/a.ts#L42', null)
    await act(() => host.querySelector('a')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    await act(() => action('复制链接文字').click())
    expect(copy).toHaveBeenLastCalledWith('copy', '文档', null)
    await act(() => host.querySelector('a')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    await act(() => action('在新标签页中打开').click())
    expect(open).toHaveBeenCalledExactlyOnceWith(url, '_blank', 'noopener,noreferrer')
    const [, report, archive] = host.querySelectorAll<HTMLElement>('[role="link"]')
    await act(() => report!.click())
    expect(actions.openFile).toHaveBeenLastCalledWith({ path: '/mnt/data/test.md' })
    await act(() => {
      press(report!, 'pointerdown')
      vi.advanceTimersByTime(500)
    })
    await act(() => action('下载').click())
    expect(actions.downloadSandbox).toHaveBeenCalledExactlyOnceWith('/mnt/data/test.md')
    await act(() => archive!.click())
    expect(actions.downloadSandbox).toHaveBeenLastCalledWith('/mnt/data/test.zip')
  } finally {
    await act(() => root.unmount())
    host.remove()
    clearToasts()
    Reflect.deleteProperty(document, 'execCommand')
    for (const { name, descriptor } of dialogMethods) {
      if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
    }
    open.mockRestore()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('聊天 diff 可选连续新行送到批注栏，项目目录外不提供批注', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const annotateDiff = vi.fn()
  const diff = '@@ -2 +5,2 @@\n-old\n+new\n+  more'
  try {
    await act(() => root.render(<FileActionsContext.Provider value={{ cwd: '/repo', openFile: vi.fn(), openDiff: vi.fn(),
      annotateDiff, diffHasSourceLines: true }}>
      <MessageItem item={{ kind: 'fileChange', id: 'change', status: 'completed', changes: [
        { path: 'src/a.ts', kind: 'update', diff }, { path: '../outside/a.ts', kind: 'update', diff },
      ] }} />
    </FileActionsContext.Provider>))
    await toggle(host.querySelector('summary')!)
    const reviewButtons = [...host.querySelectorAll('button')].filter((button) => button.textContent === '批注差异')
    expect(reviewButtons).toHaveLength(1)
    await act(() => reviewButtons[0]!.click())
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="新版本第 5 行"]')?.click())
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="新版本第 6 行"]')?.click())
    const submit = [...host.querySelectorAll('button')].find((button) => button.textContent === '添加批注')!
    await act(() => submit.click())
    expect(annotateDiff).toHaveBeenCalledExactlyOnceWith('src/a.ts#L5-L6 (差异中的新版本)\nnew\n  more')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('提交失败后在同一条用户气泡下显示状态，确认送达后清掉标记', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const message = { kind: 'user' as const, id: 'local-id', text: '保留这条消息' }
  try {
    await act(() => root.render(<MessageItem item={{ ...message, pending: true, translatingSince: Date.now() }} submission={{}} />))
    expect(host.querySelector('[role="status"]')?.textContent).toBe('正在翻译…')
    expect(host.querySelector('.qn-user-actions .qn-thinking-indicator')).toBeTruthy()
    expect(host.querySelector('[aria-label="发送中"]')).toBeNull()
    await act(() => root.render(<MessageItem item={{ ...message, pending: true, sendError: 'failed' }} />))
    expect(host.querySelector('.qn-user-bubble[data-send-error="failed"]')?.textContent).toBe(message.text)
    expect(host.querySelector('[role="status"]')?.textContent).toBe('发送失败')
    expect(host.querySelector('.qn-send-retry')).toBeNull()
    const retry = vi.fn()
    await act(() => root.render(<MessageItem item={{ ...message, pending: true, sendError: 'failed' }}
      retryAction={{ disabled: false, onClick: retry }} />))
    const button = host.querySelector<HTMLButtonElement>('.qn-send-retry')
    expect(button?.textContent).toBe('重新发送')
    await act(() => button?.click())
    expect(retry).toHaveBeenCalledOnce()
    await act(() => root.render(<MessageItem item={message} />))
    expect(host.querySelector('.qn-user-bubble')?.textContent).toBe(message.text)
    expect(host.querySelector('[role="status"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('沙箱图片在回复完成后加载，旧链接可预览，失败时保留替代文本', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const src = 'data:image/png;base64,AA=='
  const url = 'sandbox:/mnt/data/sub/preview%20image.png'
  const load = vi.fn().mockResolvedValueOnce(src).mockResolvedValueOnce(src).mockRejectedValueOnce(new Error('not_found'))
  const text = `![侧栏](${url})\n\n[![链接图](${url})](https://example.invalid)\n\n` +
    '![文件缺失](sandbox:/mnt/data/missing.png)\n\n![目录外](sandbox:/mnt/data/%2e%2e/image.png)'
  const render = (streaming: boolean) => act(() => root.render(
    <SandboxImageLoaderContext.Provider value={load}>
      <MessageItem item={{ kind: 'agent', id: 'reply', text, streaming }} />
    </SandboxImageLoaderContext.Provider>,
  ))
  try {
    await render(true)
    expect(load).not.toHaveBeenCalled()
    await render(false)
    expect(load.mock.calls.map(([url]) => url)).toEqual([url, url, 'sandbox:/mnt/data/missing.png'])
    const preview = host.querySelector('button[aria-label="查看图片：侧栏"] img')!
    expect(preview.getAttribute('src')).toBe(src)
    expect(host.querySelector('a img')?.getAttribute('src')).toBe(src)
    expect(host.querySelector('a button')).toBeNull()
    expect(host.textContent).toContain('文件缺失 · 无法加载图片')
    expect(host.textContent).toContain('目录外 · 无法加载图片')
    await act(() => preview.dispatchEvent(new Event('error')))
    expect(host.textContent).toContain('侧栏 · 无法加载图片')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('手机对话的沙箱图片文字链接打开看图页，与正文图片按出现顺序切换', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const dialogMethods = Object.entries({
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  }).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name)
    Object.defineProperty(HTMLDialogElement.prototype, name, { value, configurable: true })
    return { name, descriptor }
  })
  const first = 'sandbox:/mnt/data/light.png'
  const second = 'sandbox:/mnt/data/dark.png'
  const light = 'data:image/png;base64,AA=='
  const dark = 'data:image/png;base64,AQ=='
  const load = vi.fn((href: string) => Promise.resolve(href === first ? light : dark))
  const openFile = vi.fn()
  const downloadSandbox = vi.fn()
  const text = `[**浅色预览**](${first}) · ![深色预览](${second}) · [项目文件](./src/a.ts)`
  try {
    await act(() => root.render(<FileActionsContext.Provider value={{ cwd: '/repo', openFile, openDiff: vi.fn(), downloadSandbox }}>
      <SandboxImageLoaderContext.Provider value={load}>
        <Markdown text={text} streaming={false} />
      </SandboxImageLoaderContext.Provider>
    </FileActionsContext.Provider>))
    expect(load.mock.calls).toEqual([[second, true]])
    const preview = host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]:has(strong)')!
    expect(preview.textContent).toBe('浅色预览')
    await act(() => preview.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    await act(() => [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((btn) => btn.textContent === '下载')!.click())
    expect(downloadSandbox).toHaveBeenCalledExactlyOnceWith('/mnt/data/light.png')
    expect(load.mock.calls).toEqual([[second, true]])
    await act(() => preview.click())
    expect(load.mock.calls).toEqual([[second, true], [first]])
    expect(host.querySelector('dialog[data-placement="full"] img')?.getAttribute('src')).toBe(light)
    expect(openFile).not.toHaveBeenCalled()
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="下一张图片"]')!.click())
    expect(load.mock.calls).toEqual([[second, true], [first], [second]])
    const darkPreview = host.querySelector<HTMLImageElement>('dialog[data-placement="full"] img')!
    expect(darkPreview.getAttribute('src')).toBe(dark)
    await act(() => darkPreview.dispatchEvent(new Event('load')))
    const save = host.querySelector<HTMLAnchorElement>('a[aria-label="下载图片"]')!
    expect(save.download).toBe('dark.png')
    expect(save.href).toBe(dark)
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click())
    await act(() => host.querySelector<HTMLElement>('[role="link"]')!.click())
    expect(openFile).toHaveBeenCalledExactlyOnceWith({ path: '/repo/src/a.ts' })
  } finally {
    await act(() => root.unmount())
    host.remove()
    for (const { name, descriptor } of dialogMethods) {
      if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
    }
    vi.unstubAllGlobals()
  }
})

it('历史回复里的可视化引用可打开项目 HTML，代码块和非法引用保留原文', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const openFile = vi.fn()
  const path = '/repo/feature_a_b 预览.html'
  const reference = (value: string) => `\uE200visualize\uE202${JSON.stringify({ path: value, title: '手机和平板' })}\uE201`
  const fragment = reference(path)
  const markdown = ['前文', fragment, '```text\n' + fragment + '\n```', reference('https://example.invalid/test.html')].join('\n\n')
  try {
    await act(() => root.render(
      <FileActionsContext.Provider value={{ cwd: '/repo', openFile, openDiff: vi.fn() }}>
        <MessageItem item={{ kind: 'agent', id: 'reply', text: markdown, streaming: false }} />
      </FileActionsContext.Provider>,
    ))
    const links = [...host.querySelectorAll<HTMLElement>('[role="link"]')]
      .filter((link) => link.textContent === '查看预览：手机和平板')
    expect(links).toHaveLength(1)
    expect(host.querySelector('pre')?.textContent).toContain(fragment)
    expect(host.textContent).toContain('https://example.invalid/test.html')
    expect(openFile).not.toHaveBeenCalled()
    await act(() => links[0]!.click())
    expect(openFile).toHaveBeenCalledExactlyOnceWith({ path })
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('后台任务卡片支持触摸展开 Markdown 结果，只有摘要时直接显示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const task = { kind: 'backgroundTask' as const, id: 'task', status: 'failed' as const, summary: '手机后台提醒' }
  try {
    await act(() => root.render(<MessageItem item={{ ...task, result: '' }} />))
    expect(host.textContent).toContain('后台任务失败 · 手机后台提醒')
    expect(host.querySelector('summary')).toBeNull()
    await act(() => root.render(<MessageItem item={{ ...task, result: '**类型检查失败**' }} />))
    expect(host.textContent).not.toContain('类型检查失败')
    await toggle(host.querySelector('summary')!)
    expect(host.querySelector('strong')?.textContent).toBe('类型检查失败')
    expect(host.querySelector('.qn-user-bubble')).toBeNull()
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('用户消息在原文位置显示技能，附件仍显示成标签', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const tags = () => [...host.querySelectorAll('code.qn-user-skill')].map((tag) => tag.textContent)
  const body = () => host.querySelector('.qn-user-bubble > .whitespace-pre-wrap')?.textContent
  try {
    // Claude 回显与历史：技能写在正文开头，附件说明在末尾。
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'u',
      text: '/commit-push all 打包\n\n附件文件（请按需读取）：\n- a.ts: /work/src/a.ts' }} />))
    expect(tags()).toEqual(['/commit-push'])
    expect(body()).toBe('/commit-push all 打包')
    expect(host.querySelector('[title="/work/src/a.ts"]')?.textContent?.trim()).toBe('a.ts')
    const inline = '改技能 并发 /commit-push all'
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'inline', text: inline, skills: ['commit-push'] }} />))
    expect(tags()).toEqual(['/commit-push'])
    expect(body()).toBe(inline)
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'bridge', text: `/commit-push ${inline}` }} />))
    expect(tags()).toEqual(['/commit-push'])
    expect(body()).toBe(inline)
    // 仅有 skill 输入项时，补出的名称之间保留分隔空格。
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'm', text: '继续检查', skills: ['pdf', 'review'] }} />))
    expect(tags()).toEqual(['/pdf', '/review'])
    expect(body()).toBe('/pdf /review 继续检查')
    // 只发技能时气泡里只有技能名。
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 's', text: '', skills: ['pdf'] }} />))
    expect(tags()).toEqual(['/pdf'])
    expect(body()).toBe('/pdf')
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'p', text: '打开 /tmp/a' }} />))
    expect(tags()).toEqual([])
    expect(body()).toBe('打开 /tmp/a')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('图片预览按单条消息分组，并保持 Markdown 链接的点击动作', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const dialogPrototype = HTMLDialogElement.prototype
  const dialogMethods = Object.getOwnPropertyDescriptors(dialogPrototype)
  Object.defineProperties(dialogPrototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const image = 'data:image/png;base64,AA=='
  const otherImage = 'data:image/png;base64,AQ=='
  const openFile = vi.fn()
  const userText = '/review [截图.webp] [报告] [普通文本]\n\n附图编号（按本条消息中图片的先后顺序）：\n1. [首图.png]\n2. [截图.webp]'
  const click = (label: string) => act(() => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click())
  const current = () => host.querySelector('dialog[open]')
  const position = () => current()?.querySelector('[aria-label="图片位置"]')?.textContent
  const zoom = () => current()?.querySelector('[aria-label="图片缩放"] output')?.textContent
  const touch = (identifier: number, clientX: number, clientY = 150) => ({ identifier, clientX, clientY }) as Touch
  const dispatch = (type: string, touches: Touch[], changedTouches: Touch[] = []) => {
    const stage = current()!.querySelector('.qn-image-stage')!
    return stage.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches, changedTouches }))
  }
  const swipe = (dx: number, dy = 0) => act(() => {
    dispatch('touchstart', [touch(1, 150)])
    dispatch('touchend', [], [touch(1, 150 + dx, 150 + dy)])
  })
  try {
    await act(() => root.render(<>
      <FileActionsContext.Provider value={{ cwd: '/work', openFile, openDiff: vi.fn() }}>
        <MessageItem item={{ kind: 'user', id: 'user', text: userText, images: [image, otherImage], skills: ['review'],
          inputExtras: [{ type: 'mention', name: '报告', path: 'docs/report.md' },
            { type: 'skill', name: 'review', path: '/skills/review/SKILL.md' }] }} />
      </FileActionsContext.Provider>
      <MessageItem item={{ kind: 'agent', id: 'agent', streaming: true,
        text: `![甲](${image})\n\n[![链接图](${image})](https://example.invalid)\n\n![乙](${otherImage})` }} />
      <MessageItem item={{ kind: 'user', id: 'another', text: '单张', images: [otherImage] }} />
    </>))
    expect(host.querySelector('.qn-markdown a img')?.getAttribute('alt')).toBe('链接图')
    const skill = host.querySelector<HTMLButtonElement>('button.qn-user-skill')!
    expect(skill.textContent).toBe('/review')
    await act(() => skill.click())
    expect(openFile).toHaveBeenCalledWith({ path: '/skills/review/SKILL.md' })
    const references = [...host.querySelectorAll<HTMLButtonElement>('button.qn-user-attachment')]
    expect(references.map((label) => label.textContent)).toEqual(['截图.webp', '报告'])
    expect(references.every((label) => !label.hasAttribute('title'))).toBe(true)
    expect(references[0]?.querySelector('svg.lucide-image.qn-reference-icon')).not.toBeNull()
    expect(references[1]?.querySelector('svg.lucide-file-text.qn-reference-icon')).not.toBeNull()
    expect(host.querySelector('.qn-user-bubble')?.textContent).toContain('[普通文本]')
    await act(() => references[1]!.click())
    expect(openFile).toHaveBeenCalledWith({ path: '/work/docs/report.md' })
    await act(() => references[0]!.click())
    expect(current()?.querySelector('h2')?.parentElement?.querySelector('[aria-label="切换图片"]')).not.toBeNull()
    expect(position()).toBe('2 / 2')
    await swipe(-100)
    expect(position()).toBe('2 / 2')
    await swipe(100)
    expect(position()).toBe('1 / 2')
    await swipe(-60, 100)
    expect(position()).toBe('1 / 2')
    await swipe(-100)
    expect(position()).toBe('2 / 2')
    await click('上一张图片')
    expect(current()?.querySelector('img')?.getAttribute('src')).toBe(image)
    const previewImage = current()!.querySelector('img')!
    Object.defineProperties(previewImage, { naturalWidth: { value: 900 }, naturalHeight: { value: 600 } })
    previewImage.getBoundingClientRect = () => new DOMRect(10, 10, 280, 280)
    await act(() => previewImage.dispatchEvent(new Event('load')))
    const firstFinger = touch(1, 100)
    const secondFinger = touch(2, 200)
    await act(() => {
      dispatch('touchstart', [firstFinger])
      dispatch('touchstart', [firstFinger, secondFinger])
      expect(dispatch('touchmove', [touch(1, 85), touch(2, 215)])).toBe(false)
    })
    expect(zoom()).toBe('130%')
    await act(() => { dispatch('touchmove', [touch(1, 0), touch(2, 500)]) })
    expect(zoom()).toBe('400%')
    await act(() => { dispatch('touchmove', [touch(1, 100), touch(2, 110)]) })
    expect(zoom()).toBe('25%')
    await act(() => {
      dispatch('touchend', [firstFinger], [secondFinger])
      expect(dispatch('touchend', [], [touch(1, 20)])).toBe(false)
    })
    expect(position()).toBe('1 / 2')
    await click('适应窗口')
    expect(zoom()).toBe('100%')
    await click('放大')
    expect(zoom()).toBe('125%')
    await swipe(-100)
    expect(position()).toBe('1 / 2')
    await click('顺时针旋转 90°')
    expect(zoom()).toBe('100%')
    expect(previewImage.style.transform).toContain('rotate(90deg)')
    expect(previewImage.parentElement?.style.aspectRatio).toBe('600 / 900')
    expect(current()?.querySelector('a[download="首图.png"]')?.getAttribute('href')).toBe(image)
    await click('放大')
    await click('适应窗口')
    expect(previewImage.style.transform).toContain('rotate(90deg)')
    await swipe(-100)
    expect(position()).toBe('2 / 2')
    expect(current()?.querySelector('img')?.style.transform).toContain('rotate(0deg)')
    await click('关闭')

    await click('查看图片：甲')
    expect(current()?.querySelector('[aria-label="图片位置"]')?.textContent).toBe('1 / 2')
    await click('下一张图片')
    expect(current()?.querySelector('img')?.getAttribute('alt')).toBe('乙')
    await click('关闭')

    const lastThumbnail = [...host.querySelectorAll<HTMLButtonElement>('.qn-image-thumbnail')].at(-1)!
    await act(() => lastThumbnail.click())
    expect(current()?.querySelector('[aria-label="切换图片"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    for (const method of ['showModal', 'close'] as const) {
      if (dialogMethods[method]) Object.defineProperty(dialogPrototype, method, dialogMethods[method])
      else Reflect.deleteProperty(dialogPrototype, method)
    }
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

it('后台任务摘要过长时标题只占两行，全文收进展开区', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const summary = `状态栏文档摘要 ${'很长的内容'.repeat(30)} **结尾**`
  try {
    await act(() => root.render(<MessageItem item={{ kind: 'backgroundTask', id: 'task', status: 'completed', summary, result: '' }} />))
    const title = host.querySelector('summary span')!
    expect(title.className).toContain('line-clamp-2')
    expect(host.querySelector('strong')).toBeNull()
    await toggle(host.querySelector('summary')!)
    expect(host.querySelector('.qn-markdown strong')?.textContent).toBe('结尾')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('用户长消息超过 8 行或 600 字折叠，可展开收起；短消息不折叠', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  expect(isLongUserText('短消息')).toBe(false)
  expect(isLongUserText('行\n'.repeat(8))).toBe(true)
  expect(isLongUserText('字'.repeat(601))).toBe(true)
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'u', text: '日志\n'.repeat(20) }} />))
    const toggle = host.querySelector<HTMLButtonElement>('.qn-fold-toggle')!
    expect(host.querySelector('.line-clamp-8')).not.toBeNull()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await act(() => toggle.click())
    expect(host.querySelector('.line-clamp-8')).toBeNull()
    expect(toggle.textContent).toBe('收起')
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'short', text: '你好' }} />))
    expect(host.querySelector('.qn-fold-toggle')).toBeNull()
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('在回复上方显示完成时间，跨午夜后补上本地日期', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 10, 26, 23, 59, 59))
  const completed = new Date(2026, 10, 26, 23, 58)
  const host = document.createElement('div')
  const root = createRoot(host)
  const reply = { kind: 'agent' as const, id: 'reply', text: '内容', completedAtMs: completed.getTime() }
  try {
    await act(() => root.render(<MessageItem item={{ ...reply, streaming: true }} />))
    expect(host.querySelector('time')).toBeNull()
    await act(() => root.render(<MessageItem item={{ ...reply, streaming: false }} />))
    const time = host.querySelector('time')!
    expect(time.textContent).toBe('23:58:00')
    expect(time.dateTime).toBe(completed.toISOString())
    expect(time.nextElementSibling?.classList.contains('qn-markdown')).toBe(true)
    await act(() => vi.advanceTimersByTime(1000))
    expect(host.querySelector('time')?.textContent).toBe('2026-11-26 23:58:00')
  } finally {
    await act(() => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('代码块写明语言并可单独复制，语言名和按钮不进入回复的纯文本', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const host = document.createElement('div')
  const root = createRoot(host)
  const text = '说明\n\n```ts\nconst a = 1\n  a + 1\n```\n\n```\n无语言\n```\n\n> 引用'
  try {
    await act(() => root.render(<Markdown text={text} streaming={false} />))
    const heads = [...host.querySelectorAll<HTMLElement>('.qn-code-block-head')]
    expect(heads.map((head) => head.dataset.lang)).toEqual(['ts', '代码'])
    expect(heads.map((head) => head.textContent)).toEqual(['', ''])
    await act(async () => heads[0]!.querySelector('button')!.click())
    expect(writeText).toHaveBeenCalledExactlyOnceWith('const a = 1\n  a + 1')
    expect(heads[0]!.querySelector('button')?.getAttribute('aria-label')).toBe('已复制')
    expect(heads[1]!.querySelector('button')?.getAttribute('aria-label')).toBe('复制代码')
  } finally {
    await act(() => root.unmount())
    clearToasts()
    vi.unstubAllGlobals()
  }
})

it('回复可直接复制 Markdown，菜单可复制纯文本或引用，自己的消息另有编辑入口', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const originalExec = Object.getOwnPropertyDescriptor(document, 'execCommand')
  const dialogMethods = Object.entries({
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  }).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name)
    Object.defineProperty(HTMLDialogElement.prototype, name, { value, configurable: true })
    return { name, descriptor }
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  const onQuote = vi.fn()
  const text = '**原文**'
  const buttons = () => [...host.querySelectorAll('button')]
  const toolbar = () => host.querySelector<HTMLButtonElement>('button[aria-label="消息操作"]')!
  const copyReply = () => host.querySelector<HTMLButtonElement>('button[aria-label="复制 Markdown 源文"]')!
  const action = (label: string) => buttons().find((button) => button.textContent === label)!
  try {
    const reply = { kind: 'agent' as const, id: 'reply', text }
    await act(() => root.render(<MessageItem item={{ ...reply, streaming: true }} onQuote={onQuote} />))
    expect(buttons()).toEqual([])
    await act(() => root.render(<MessageItem item={{ ...reply, streaming: false }} onQuote={onQuote} />))
    const quote = host.querySelector<HTMLButtonElement>('button[aria-label="引用"]')!
    expect(buttons()).toEqual([copyReply(), quote, toolbar()])
    await act(() => quote.click())
    expect(host.querySelector('.qn-quote-passage[aria-pressed="true"]')?.textContent).toBe('原文')
    await act(() => action('引用').click())
    expect(onQuote).toHaveBeenCalledExactlyOnceWith('原文')
    await act(async () => copyReply().click())
    expect(writeText).toHaveBeenCalledExactlyOnceWith(text)
    expect(host.querySelector('dialog')).toBeNull()
    expect(host.querySelector('button[aria-label="已复制"] .lucide-check')).not.toBeNull()
    await act(() => vi.advanceTimersByTime(1600))
    expect(copyReply()).not.toBeNull()
    Object.defineProperty(host.querySelector('.qn-markdown')!, 'innerText', { value: '原文' })
    await act(() => toolbar().click())
    await act(async () => action('复制纯文本').click())
    expect(writeText).toHaveBeenLastCalledWith('原文')
    expect(host.querySelector('dialog')).toBeNull()
    expect(useToasts.getState().items).toMatchObject([{ message: '已复制', tone: 'ok' }])
    await act(() => toolbar().click())
    await act(async () => action('复制 Markdown 源文').click())
    expect(writeText).toHaveBeenLastCalledWith(text)
    expect(host.querySelector('dialog')).toBeNull()
    expect(useToasts.getState().items).toHaveLength(1)

    let rejectCopy!: (error: Error) => void
    writeText.mockReturnValueOnce(new Promise<void>((_, reject) => { rejectCopy = reject }))
    await act(() => toolbar().click())
    await act(() => action('复制 Markdown 源文').click())
    expect(host.querySelector('dialog')).toBeNull()
    await act(() => toolbar().click())
    await act(async () => rejectCopy(new Error('permission denied')))
    expect(useToasts.getState().items).toMatchObject([{ message: '复制失败', tone: 'error' }])
    expect(host.querySelector('dialog[open]')).not.toBeNull()
    expect(host.querySelector('.qn-message-actions [role="status"]')).toBeNull()
    expect(action('引用到对话')).toBeUndefined()
    expect(action('回复')).toBeUndefined()
    await act(() => action('关闭').click())
    expect(host.querySelector('dialog')).toBeNull()

    const fallbackCopy = vi.fn(() => {
      expect(host.querySelector('dialog')).toBeNull()
      expect(document.querySelector('textarea')?.value).toBe('原文')
      return true
    })
    Object.defineProperty(document, 'execCommand', { value: fallbackCopy, configurable: true })
    vi.stubGlobal('navigator', {})
    await act(() => toolbar().click())
    await act(() => action('复制纯文本').click())
    expect(fallbackCopy).toHaveBeenCalledExactlyOnceWith('copy')
    expect(useToasts.getState().items).toMatchObject([{ message: '已复制', tone: 'ok' }])
    vi.stubGlobal('navigator', { clipboard: { writeText } })

    const onResend = vi.fn().mockResolvedValue(true)
    const annotated = '> 60 秒节流\n加大一点'
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'own', text: annotated }} onQuote={onQuote} onResend={onResend}
      resendNote={{ text: '这条消息及之后的旧对话将被替换。' }} />))
    expect(host.querySelector('figcaption')?.textContent).toBe('引用原文')
    expect(host.querySelector('blockquote')?.textContent).toBe('60 秒节流')
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'reply-sent', text: '> ' + replyQuote('上一条').replace('\n', '\n> ') + '\n\n继续' }} />))
    expect(host.querySelector('figcaption')?.textContent).toBe('回复')
    expect(host.querySelector('blockquote')?.textContent).toBe('上一条')
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'own', text: annotated }} onQuote={onQuote} onResend={onResend}
      resendNote={{ text: '这条消息及之后的旧对话将被替换。' }} />))
    expect(host.querySelector('.qn-sent-comment .qn-sent-label')?.textContent).toBe('评论')
    expect(host.querySelector('.qn-sent-comment .qn-sent-response')?.textContent).toBe('加大一点')
    // 与电脑版一致：气泡下常驻复制、编辑。
    expect(buttons().map((button) => button.getAttribute('aria-label'))).toEqual(['复制消息', '编辑消息'])
    await act(async () => buttons()[0]!.click())
    expect(writeText).toHaveBeenLastCalledWith(annotated)
    expect(useToasts.getState().items).toMatchObject([{ message: '已复制', tone: 'ok' }])
    // 不改内容也能提交，即原样重发；编辑时说明哪些历史会被替换。
    await act(() => buttons()[1]!.click())
    expect(host.textContent).toContain('这条消息及之后的旧对话将被替换。')
    expect(action('重新发送').disabled).toBe(false)
    // 引用在编辑时显示为卡片，评论单独编辑，输入框里不出现 "> " 标记。
    expect(host.querySelector<HTMLTextAreaElement>('.qn-revision-editor textarea')?.value).toBe('')
    expect(host.querySelector<HTMLTextAreaElement>('form .qn-sent-comment textarea')?.value).toBe('加大一点')
    expect(host.querySelector('form .qn-sent-quote')?.textContent).toBe('60 秒节流')
    // host 未挂到文档上，jsdom 不会因点击提交按钮触发表单提交，直接派发 submit。
    await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(onResend).toHaveBeenCalledWith(annotated, [])
    const skill = { type: 'skill', name: 'skill:review', path: '/work/skills/review/SKILL.md' } as const
    const draft = '/skill:review all  先检查  /skill:review all  再检查'
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'own', text: draft, skills: [skill.name], inputExtras: [skill] }}
      onResend={onResend} />))
    await act(() => buttons()[1]!.click())
    const editor = host.querySelector('.qn-revision-editor')!
    expect(editor.querySelector('textarea')?.value).toBe(draft)
    expect([...editor.querySelectorAll('[data-inline-code]')].map((node) => node.textContent))
      .toEqual(['/skill:review', '/skill:review'])
    await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(onResend).toHaveBeenLastCalledWith(draft, [skill])
    // 不能编辑时（如运行中）只剩复制。
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'own', text }} onQuote={onQuote} />))
    expect(buttons()).toHaveLength(1)
    expect(host.querySelector('[aria-label="编辑消息"]')).toBeNull()
    await act(() => root.render(<MessageItem item={{ kind: 'user', id: 'own', text }} onQuote={onQuote} onResend={onResend} />))
    await act(() => {
      host.querySelector('.qn-user-bubble')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    })
    expect(buttons().map((button) => button.textContent)).toEqual(expect.arrayContaining(['编辑并重发', '引用到对话', '复制文本']))
  } finally {
    await act(() => root.unmount())
    clearToasts()
    vi.useRealTimers()
    if (originalExec) Object.defineProperty(document, 'execCommand', originalExec)
    else Reflect.deleteProperty(document, 'execCommand')
    for (const { name, descriptor } of dialogMethods) {
      if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
    }
    vi.unstubAllGlobals()
  }
})

it('折叠时不读取命令输出，展开工具组只挂载当前一批', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const readOutput = vi.fn(() => '命令详情')
  const items = Array.from({ length: 61 }, (_, index) => ({
    kind: 'command' as const, id: `cmd-${index}`, command: `测试命令 ${index}`, status: 'completed',
    get output() { return readOutput() },
  }))
  const button = (text: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === text)!
  try {
    await act(() => root.render(<ToolGroup items={items} onQuote={vi.fn()} />))
    const groupSummary = host.querySelector('summary')!
    expect(host.querySelectorAll('details')).toHaveLength(1)
    expect(readOutput).not.toHaveBeenCalled()

    await toggle(groupSummary)
    expect(host.querySelectorAll('details.qn-tool')).toHaveLength(30)
    expect(readOutput).not.toHaveBeenCalled()

    await toggle(host.querySelector('details.qn-tool summary')!)
    expect(host.querySelector('pre')?.textContent).toBe('命令详情')
    expect(readOutput).toHaveBeenCalledOnce()
    expect(button('上一批').disabled).toBe(true)

    await act(() => button('下一批').click())
    expect(host.querySelectorAll('details.qn-tool')).toHaveLength(30)
    expect(host.querySelector('details.qn-tool summary')?.textContent).toContain('测试命令 30')
    expect(host.querySelector('pre')).toBeNull()

    await act(() => button('下一批').click())
    expect(host.querySelectorAll('details.qn-tool')).toHaveLength(1)
    expect(button('下一批').disabled).toBe(true)
    await act(() => button('上一批').click())
    expect(host.querySelectorAll('details.qn-tool')).toHaveLength(30)

    await toggle(groupSummary)
    expect(host.querySelectorAll('details')).toHaveLength(1)
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('展开文件改动后可预览并打开完整差异', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const openDiff = vi.fn()
  const diff = '@@ -1 +1 @@\n-旧内容\n+新内容'
  const readDiff = vi.fn(() => diff)
  try {
    await act(() => root.render(
      <FileActionsContext.Provider value={{ cwd: '/project', openFile: vi.fn(), openDiff }}>
        <MessageItem item={{ kind: 'fileChange', id: 'change', status: 'completed', changes: [
          { path: 'test.txt', kind: 'update', get diff() { return readDiff() } },
        ] }} />
      </FileActionsContext.Provider>,
    ))
    const summary = host.querySelector('summary')!
    expect(readDiff).not.toHaveBeenCalled()
    expect(host.querySelector('pre')).toBeNull()
    await toggle(summary)
    expect(host.querySelector('pre')?.textContent).toContain('+新内容')
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="查看 test.txt 的差异"]')!
    await act(() => button.click())
    expect(openDiff).toHaveBeenCalledWith('/project/test.txt', diff)
    await toggle(summary)
    expect(host.querySelector('pre')).toBeNull()
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('手机已完成的 Mermaid 围栏可放大并切换源码，普通代码保持原样', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const preview = await import('@qn/codex-client/browser/mermaidPreview')
  const observer = vi.spyOn(preview, 'observeMermaid').mockImplementation((_element, _code, update) => {
    update('data:image/svg+xml,test')
    return () => {}
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const text = '```mermaid\nflowchart LR\n A-->B\n```\n\n```ts\nconst a = 1\n```'
  try {
    await act(() => root.render(<Markdown text={text} streaming />))
    expect(observer).not.toHaveBeenCalled()
    await act(() => root.render(<Markdown text={text} streaming={false} />))
    expect(host.querySelector('button[aria-haspopup="dialog"] img[alt="Mermaid"]')).not.toBeNull()
    expect(host.querySelector('pre')?.textContent).toContain('const a')
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="查看源码"]')!.click())
    expect(host.querySelector('pre')?.textContent).toContain('A-->B')
  } finally {
    await act(() => root.unmount())
    observer.mockRestore()
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('回复里目录清单下的文件和嵌套路径都按该目录打开', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const actions = { cwd: '/repo', openFile: vi.fn(), openDiff: vi.fn() }
  const text = '文件在 `docs/internal/reports/` 下：\n\n- `report.md`\n- `assets/cli-flow.svg`'
  try {
    await act(() => root.render(<FileActionsContext.Provider value={actions}>
      <Markdown text={text} streaming={false} />
    </FileActionsContext.Provider>))
    for (const link of host.querySelectorAll<HTMLElement>('li [role="link"]')) await act(() => link.click())
    expect(actions.openFile.mock.calls).toEqual([
      [{ path: '/repo/docs/internal/reports/report.md' }], [{ path: '/repo/docs/internal/reports/assets/cli-flow.svg' }],
    ])
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('手机工作摘要保留行内速度，无工作步骤时不提供展开入口', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(() => root.render(<WorkGroup onQuote={() => {}} work={{
      kind: 'work', key: 'speed', durationMs: 5000, entries: [],
      tokenSpeed: { firstMs: 1000, input: 1200, cached: 1000, output: 240, generationMs: 3000, samples: 1 },
    }} />))
    expect(host.textContent).toContain('≈80 tok/s')
    expect(host.textContent).not.toContain('平均输出')
    expect(host.querySelector('details')).toBeNull()
    expect(host.textContent).not.toContain('首请求输入')

    await act(() => root.render(<WorkGroup onQuote={() => {}} work={{
      kind: 'work', key: 'steps', durationMs: 5000,
      entries: [{ kind: 'item', key: 'step', item: { kind: 'agent', id: 'step', text: '处理中', streaming: false } }],
      tokenSpeed: { firstMs: 1000, output: 240, generationMs: 3000 },
    }} />))
    await toggle(host.querySelector('summary')!)
    expect(host.textContent).toContain('处理中')
    expect(host.textContent).not.toContain('首个 Token 等待')
    expect(host.textContent).not.toContain('不宜直接比较')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('屏外沙箱图片挂载时不请求，进入视口时只请求缩略图', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let notify!: (entries: { isIntersecting: boolean }[]) => void
  const disconnect = vi.fn()
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: typeof notify) { notify = cb }
    observe() {}
    disconnect = disconnect
  })
  const root = createRoot(document.createElement('div'))
  const load = vi.fn().mockResolvedValue('data:image/jpeg;base64,AA==')
  const url = 'sandbox:/mnt/data/large.png'
  try {
    await act(() => root.render(<SandboxImageLoaderContext.Provider value={load}>
      <Markdown text={`![图](${url})`} streaming={false} />
    </SandboxImageLoaderContext.Provider>))
    await act(() => notify([{ isIntersecting: false }]))
    expect(load).not.toHaveBeenCalled()
    await act(() => notify([{ isIntersecting: true }]))
    expect(load).toHaveBeenCalledExactlyOnceWith(url, true)
    expect(disconnect).toHaveBeenCalled()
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
    await act(() => root.render(<MessageItem item={{ ...base, summary, status }} active />))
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

it('查看过的图片进入视口才取缩略图，工具返回的图片直接显示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('IntersectionObserver', undefined)
  const host = document.createElement('div')
  const root = createRoot(host)
  const load = vi.fn(async (path: string) => {
    if (path.endsWith('gone.png')) throw new Error('forbidden')
    return 'data:image/jpeg;base64,AA=='
  })
  const read = (id: string, target: string) => ({ kind: 'other', id, type: 'dynamicToolCall', summary: 'read', status: 'completed',
    toolDetails: { name: 'read', result: '', target } }) as const
  const shot: ItemView = { kind: 'other', id: 's', type: 'mcpToolCall', summary: 'shot', status: 'completed',
    toolDetails: { name: 'browser · shot', result: '', images: ['data:image/png;base64,BB=='] } }
  const show = (loader: typeof load | null) => act(() => root.render(<SandboxImageLoaderContext.Provider value={loader}>
    <ToolGroup items={[read('a', '/repo/a.png'), read('b', '/home/gone.png'), shot]} onQuote={vi.fn()} />
  </SandboxImageLoaderContext.Provider>))
  const images = () => [...host.querySelectorAll('[data-tool-images] img')].map((image) => image.getAttribute('src'))
  try {
    await show(load)
    expect(load.mock.calls).toEqual([['/repo/a.png', true], ['/home/gone.png', true]])
    expect(images()).toEqual(['data:image/jpeg;base64,AA==', 'data:image/png;base64,BB=='])
    expect(host.querySelector('[role="img"][aria-label="gone.png（图片加载失败）"]')).not.toBeNull()
    // 没有可用连接时只留工具自带的图片。
    await show(null)
    expect(images()).toEqual(['data:image/png;base64,BB=='])
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('关闭显示查看的图片后不再读取，生成的图片仍显示；超过 8 张时可全部展开', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('IntersectionObserver', undefined)
  const load = vi.fn(async () => 'data:image/jpeg;base64,AA==')
  const setShown = (showViewedImages: boolean) => useMobilePreferences.setState({ showViewedImages })
  const host = document.createElement('div')
  const root = createRoot(host)
  const step = (id: string, type: string, toolDetails: object): ItemView => ({ kind: 'other', id, type, summary: '', status: 'completed',
    toolDetails: { name: 'read', result: '', ...toolDetails } })
  const reads = Array.from({ length: 10 }, (_, index) => step(`r${index}`, 'dynamicToolCall', { target: `/repo/${index}.png` }))
  const generated = step('g', 'imageGeneration', { images: ['data:image/png;base64,GG=='] })
  const images = () => [...host.querySelectorAll('[data-tool-images] img')].map((image) => image.getAttribute('src'))
  const more = () => host.querySelector<HTMLButtonElement>('[data-tool-images] button[aria-expanded]')
  const show = (items: ItemView[]) => act(() => root.render(<SandboxImageLoaderContext.Provider value={load}>
    <ToolGroup items={items} onQuote={vi.fn()} />
  </SandboxImageLoaderContext.Provider>))
  try {
    setShown(false)
    await show([...reads, generated])
    expect(images()).toEqual(['data:image/png;base64,GG=='])
    expect(load).not.toHaveBeenCalled()

    await act(() => setShown(true))
    expect(images()).toHaveLength(8)
    expect(more()?.textContent).toBe('另有 3 张图片')
    await act(() => more()!.click())
    expect(images()).toHaveLength(11)
    await act(() => more()!.click())
    expect(images()).toHaveLength(8)
  } finally {
    setShown(true)
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
