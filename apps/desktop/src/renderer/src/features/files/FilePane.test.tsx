// @vitest-environment jsdom
import { EditorView } from '@codemirror/view'
import { act, createRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Composer } from '../../components/Composer'
import { ReplyMarkdown } from '../../components/MessageMarkdown'
import { TooltipProvider } from '../../components/primitives'
import { MessageFileContext } from '../../components/useMessageFileContext'
import { copyText } from '../../lib/clipboard'
import * as imageClipboard from '../composer/imageClipboard'
import { closeBrowserPreview, useBrowserPreview } from '../../store/browserPreview'
import { useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { useTargets } from '../../store/targets'
import { serverCall } from '../workspace/serverCall'
import { openFile } from '../workspace/openers'
import { FilePane } from './FilePane'
import { createTab } from './filesModel'
import { useFiles } from './filesStore'

vi.mock('../../lib/clipboard', () => ({ copyText: vi.fn(async () => true) }))
vi.mock('../workspace/serverCall', () => ({ onServerEvt: vi.fn(), serverCall: vi.fn() }))

const initialChat = useCodex.getState()
const initialTarget = useTargets.getState()
const initialDock = useDock.getState()
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Element.prototype.scrollIntoView = vi.fn()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  closeBrowserPreview()
  useFiles.getState().closeAll()
  useCodex.setState(initialChat, true)
  useTargets.setState(initialTarget, true)
  useDock.setState(initialDock, true)
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

/** 源码视图还会读取 HEAD 版本作改动标记，文件读取次数单独统计。 */
const fileReads = () => vi.mocked(serverCall).mock.calls.filter(([, method]) => method === 'fs.read')

const menuItem = (label: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
  .find((item) => item.textContent === label)!

async function openEditorMenu(element: Element, clientY = 60) {
  await act(() => element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientY })))
}

it.each([
  ['主聊', undefined, 'main-target'],
  ['侧聊', { targetId: 'side-target', cwd: '/side' }, 'side-target'],
] as const)('%s 的历史预览引用打开对应目标的 HTML，可以切换源码和重开', async (_label, context, targetId) => {
  const path = '/workspace/.dev/feature_a_b 预览.html'
  const reference = `\uE200visualize\uE202${JSON.stringify({ path, title: '平板布局' })}\uE201`
  const content = '<details open><summary>Git 信息</summary>main</details><script>void 0</script>'
  const size = new TextEncoder().encode(content).length
  vi.mocked(serverCall).mockResolvedValue({
    path, content, size, mtimeMs: 1, offset: 0, length: size, encoding: 'utf8', truncated: false, binary: false,
  })
  useCodex.setState({ currentTargetId: 'main-target', currentCwd: '/workspace' })
  useDock.getState().setView('chat')

  await act(() => root.render(<TooltipProvider>
    <MessageFileContext.Provider value={context}>
      <ReplyMarkdown text={`前文\n\n${reference}\n\n\`\`\`text\n${reference}\n\`\`\``} streaming={false} />
    </MessageFileContext.Provider>
    <FilePane />
  </TooltipProvider>))
  const links = [...host.querySelectorAll<HTMLButtonElement>('button')].filter((button) => button.textContent === '查看预览：平板布局')
  expect(links).toHaveLength(1)
  expect(serverCall).not.toHaveBeenCalled()
  await act(() => links[0]!.click())
  expect(serverCall).toHaveBeenCalledWith(targetId, 'fs.read', { path })
  const frame = host.querySelector('iframe')!
  expect(frame.getAttribute('sandbox')).toBe('')
  expect(frame.srcdoc).toContain('<details open=""><summary>Git 信息</summary>')
  expect(frame.srcdoc).not.toContain('<script>')
  expect(host.querySelector('.cm-editor')).toBeNull()

  const source = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="HTML 视图"] button')]
    .find((button) => button.textContent === '查看源码')!
  await act(() => source.click())
  expect(host.querySelector('iframe')).toBeNull()
  expect(host.querySelector('.cm-editor')).not.toBeNull()
  await act(() => links[0]!.click())
  expect(host.querySelector('iframe')).not.toBeNull()
  expect(useFiles.getState().tabs).toHaveLength(1)
})

it('沙箱大 HTML 自动续读并静态预览，保留 SVG 图片，不进入脚本运行模式', async () => {
  vi.stubGlobal('qn', { browserPreview: {} })
  const path = '/mnt/data/发版说明.html'
  const size = 2 * 1024 * 1024 + 100
  const base = { path, size, mtimeMs: 1, encoding: 'utf8' as const, binary: false }
  const first = '<h1>Q4</h1>'.padEnd(size - 100)
  const last = '<img src="data:image/svg+xml;base64,PHN2Zy8+"><script>bad()</script><p>end</p>'.padEnd(100)
  vi.mocked(serverCall)
    .mockResolvedValueOnce({ ...base, offset: 0, length: first.length, content: first, truncated: true })
    .mockResolvedValueOnce({ ...base, offset: first.length, length: 100, content: last, truncated: false })
  useCodex.setState({ currentTargetId: 'ssh', currentCwd: '/repo' })
  await act(() => root.render(<TooltipProvider><FilePane /></TooltipProvider>))
  await act(async () => openFile({ targetId: 'ssh', path, preview: true }))
  expect(serverCall).toHaveBeenLastCalledWith('ssh', 'fs.project.preview', {
    root: '/mnt/data', path: '发版说明.html', offset: first.length,
  })
  const frame = host.querySelector('iframe')!
  expect(frame.getAttribute('sandbox')).toBe('')
  expect(frame.srcdoc).toContain('data:image/svg+xml;base64,PHN2Zy8+')
  expect(frame.srcdoc).toContain('<p>end</p>')
  expect(frame.srcdoc).not.toContain('bad()')
  expect(host.textContent).toContain('页面脚本已停用')
  expect(host.querySelector('[aria-label="在网页预览中运行"]')).toBeNull()
  expect(useBrowserPreview.getState().request).toBeNull()
})

it('对话 HTML 链接复用原标签，源码编辑保留到预览，含脚本时点击直接在网页预览中运行', async ({ onTestFinished }) => {
  const rects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  const bounds = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')
  onTestFinished(() => {
    if (!rects) Reflect.deleteProperty(Range.prototype, 'getClientRects')
    if (!bounds) Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
  })
  // jsdom 不做排版，CodeMirror 在下一帧测量源码文字时需要 Range 的几何接口。
  Range.prototype.getClientRects ??= () => document.body.getClientRects()
  Range.prototype.getBoundingClientRect ??= () => new DOMRect()
  const path = 'D:\\code\\qingcode-next\\tmp\\thinking-preview\\index.html'
  const content = '<style>@keyframes spin { to { rotate: 1turn } } circle { animation: spin 1s infinite }</style>\n' +
    '<svg viewBox="0 0 14 14"><circle cx="7" cy="7" r="5" /></svg><script>void 0</script>'
  const size = new TextEncoder().encode(content).length
  vi.mocked(serverCall).mockResolvedValue({
    path, content, size, mtimeMs: 1, offset: 0, length: size, encoding: 'utf8', truncated: false, binary: false,
  })
  useCodex.setState({ currentTargetId: 'ssh-windows', currentCwd: 'D:\\code\\qingcode-next' })
  useDock.getState().setView('chat')
  vi.stubGlobal('qn', { browserPreview: {} })

  await act(() => root.render(<TooltipProvider>
    <ReplyMarkdown text={'打开 `tmp/thinking-preview/index.html` · [预览](file:///d:/code/qingcode-next/tmp/thinking-preview/index.html) · ' +
      '[第 2 行](file:///D:/code/qingcode-next/tmp/thinking-preview/index.html#L2)'} streaming={false} />
    <FilePane scope={{ targetId: 'other-target', cwd: '/other' }} />
  </TooltipProvider>))
  const link = host.querySelector<HTMLElement>('code [role="button"]')!
  const [previewLink, sourceLink] = host.querySelectorAll<HTMLAnchorElement>('a')
  await act(() => link.click())
  expect(fileReads()).toEqual([['ssh-windows', 'fs.read', { path }]])
  const { id } = useFiles.getState().tabs[0]!
  // 点击即运行，文件面板留在源码，不再先显示脚本停用提示。
  expect(useDock.getState().view).toBe('preview')
  expect(useBrowserPreview.getState().request).toMatchObject({ targetId: 'ssh-windows', document: { name: 'index.html', html: content } })
  expect(useFiles.getState().tabs).toMatchObject([{ id, view: 'source' }])
  expect(host.querySelector('[role="note"]')).toBeNull()
  await act(() => closeBrowserPreview())

  const group = host.querySelector('[role="group"][aria-label="HTML 视图"]')!
  const [preview, source] = group.querySelectorAll('button')
  expect(preview!.textContent).toBe('HTML 预览')
  expect(source!.textContent).toBe('查看源码')
  expect(source!.getAttribute('aria-pressed')).toBe('true')
  await act(() => preview!.click())
  expect(preview!.getAttribute('aria-pressed')).toBe('true')
  expect(host.querySelector('iframe')?.srcdoc).toContain('@keyframes spin')
  expect(host.querySelector('iframe')?.srcdoc).not.toContain('<script>')
  expect(useBrowserPreview.getState().request).toBeNull()

  await act(() => source!.click())
  const editor = EditorView.findFromDOM(host.querySelector<HTMLElement>('.cm-editor')!)!
  const edit = '\n<p>未保存的修改</p>'
  await act(() => editor.dispatch({ changes: { from: editor.state.doc.length, insert: edit } }))

  await act(() => previewLink!.click())
  expect(useBrowserPreview.getState().request).toMatchObject({ document: { html: content + edit } })
  await act(() => closeBrowserPreview())
  await act(() => preview!.click())
  const frame = host.querySelector('iframe')!
  expect(frame.srcdoc).toContain('@keyframes spin')
  expect(frame.srcdoc).toContain('<circle')
  expect(frame.srcdoc).toContain(edit)

  await act(() => sourceLink!.click())
  expect(host.querySelector('iframe')).toBeNull()
  expect(EditorView.findFromDOM(host.querySelector<HTMLElement>('.cm-editor')!)!.state.doc.toString()).toBe(content + edit)
  expect(useFiles.getState().tabs).toMatchObject([{ id, line: 2, dirty: true }])

  await act(() => preview!.click())
  expect(host.querySelector('iframe')?.srcdoc).not.toContain('<script>')
  expect(useBrowserPreview.getState().request).toBeNull()
  // 停用脚本的提示条同样提供运行入口。
  const note = host.querySelector('[role="note"]')!
  expect(note.textContent).toContain('页面脚本已停用')
  await act(() => note.querySelector('button')!.click())
  expect(useBrowserPreview.getState().request).toMatchObject({
    targetId: 'ssh-windows', document: { name: 'index.html', html: content + edit },
  })
  await act(() => closeBrowserPreview())
  await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="在网页预览中运行"]')!.click())
  expect(useDock.getState().view).toBe('preview')
  expect(useBrowserPreview.getState().request).toMatchObject({
    targetId: 'ssh-windows', document: { name: 'index.html', html: content + edit },
  })

  await act(() => closeBrowserPreview())
  expect(useDock.getState().view).toBe('chat')
  expect(useFiles.getState()).toMatchObject({ activeId: id, open: true, tabs: [{ id, content: content + edit, view: 'preview', dirty: true }] })
  expect(fileReads()).toHaveLength(1)
  await act(() => useFiles.getState().edit(id, content))
})

it('本机 HTML 的脚本提示和工具栏直接用默认浏览器打开，未保存时说明，远程目标不提供', async () => {
  const path = 'D:\\work\\index.html'
  const openLocalPath = vi.fn(async () => 'opened' as const)
  vi.stubGlobal('qn', { browserPreview: {}, openLocalPath })
  const tab = { ...createTab({ kind: 'file', targetId: 'local', path }, 'html'), content: '<script>void 0</script>',
    status: 'ready' as const, view: 'preview' as const }
  useFiles.setState({ tabs: [tab], activeId: tab.id, open: true })
  useTargets.setState({ notice: null })
  await act(() => root.render(<TooltipProvider><FilePane /></TooltipProvider>))
  const button = host.querySelector<HTMLButtonElement>('[role="note"] button')!
  expect(button.textContent).toBe('在默认浏览器中打开')
  await act(async () => button.click())
  expect(openLocalPath).toHaveBeenCalledExactlyOnceWith(path, 'open')
  expect(useTargets.getState().notice).toBeNull()
  expect(useBrowserPreview.getState().request).toBeNull()
  expect(host.querySelector('button[aria-label="在网页预览中运行"]')).not.toBeNull()

  await act(() => useFiles.setState({ tabs: [{ ...tab, dirty: true }] }))
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="在默认浏览器中打开"]')!.click())
  expect(useTargets.getState().notice).toBe('浏览器打开的是已保存的版本，未保存的修改不会显示')

  openLocalPath.mockRejectedValueOnce(new Error('failed'))
  await act(async () => host.querySelector<HTMLButtonElement>('[role="note"] button')!.click())
  expect(useTargets.getState().notice).toBe(`无法打开 ${path}`)

  await act(() => useFiles.setState({ tabs: [{ ...tab, targetId: 'ssh-windows' }] }))
  expect(host.querySelector('[role="note"] button')?.textContent).toBe('在网页预览中运行')
  expect(host.querySelector('button[aria-label="在默认浏览器中打开"]')).toBeNull()
})

it('点击本机 HTML 预览链接：含脚本时直接用默认浏览器打开，纯静态页和非预览入口不触发', async () => {
  const openLocalPath = vi.fn(async () => 'opened' as const)
  vi.stubGlobal('qn', { browserPreview: {}, openLocalPath })
  const read = (content: string) => vi.mocked(serverCall).mockResolvedValueOnce({
    path: '', content, size: content.length, mtimeMs: 1, offset: 0, length: content.length, encoding: 'utf8', truncated: false, binary: false,
  })
  const active = () => useFiles.getState().tabs.find((tab) => tab.id === useFiles.getState().activeId)

  read('<p>静态</p>')
  await act(async () => openFile({ targetId: 'local', path: 'D:\\work\\static.html', preview: true }))
  expect(active()).toMatchObject({ status: 'ready', view: 'preview' })
  // Agent 的 qn open 与文件树不带 preview。
  read('<script>void 0</script>')
  await act(async () => openFile({ targetId: 'local', path: 'D:\\work\\tree.html' }))
  expect(active()).toMatchObject({ status: 'ready', view: 'preview' })
  expect(openLocalPath).not.toHaveBeenCalled()

  const path = 'D:\\work\\app.html'
  read('<script>void 0</script>')
  await act(async () => openFile({ targetId: 'local', path, preview: true }))
  expect(openLocalPath).toHaveBeenCalledExactlyOnceWith(path, 'open')
  expect(active()).toMatchObject({ path, view: 'source' })
  expect(useBrowserPreview.getState().request).toBeNull()
  await act(async () => openFile({ targetId: 'local', path, preview: true }))
  expect(openLocalPath).toHaveBeenCalledTimes(2)
})

it.each([
  ['codex', 'local', '/work', '/work/src/my notes.md'],
  ['claude', 'ssh-linux', '/work', '/work/src/my notes.md'],
  ['pi', 'ssh-windows', 'C:\\work', 'C:\\work\\src\\my notes.md'],
] as const)('从源码和 Markdown 预览追加行引用到 %s 主对话，保留草稿并聚焦', async (agent, targetId, cwd, path) => {
  const content = 'first\nsecond\nthird'
  const tab = { ...createTab({ kind: 'file', targetId, path }, 'range'), content, status: 'ready' as const, view: 'source' as const }
  useFiles.setState({ tabs: [tab], activeId: tab.id })
  useCodex.setState({ currentTargetId: targetId, currentCwd: cwd, currentAgent: agent })
  useDock.getState().setView('files')
  const boundary = createRef<HTMLDivElement>()
  const onSend = vi.fn()
  function Workbench() {
    const [draft, setDraft] = useState('已有草稿')
    const [side, setSide] = useState('侧聊草稿')
    const files = useDock((state) => state.view === 'files')
    const props = { agent, suggestionBoundaryRef: boundary, onSend, onInterrupt: vi.fn(), running: false,
      sending: false, error: null, onClearError: vi.fn() }
    return <TooltipProvider>
      <div hidden={files}>
        <Composer {...props} value={draft} onChange={setDraft} />
        <Composer {...props} compact value={side} onChange={setSide} />
      </div>
      {files && <FilePane primary scope={{ targetId, cwd }} />}
    </TooltipProvider>
  }

  await act(() => root.render(<Workbench />))
  const editor = EditorView.findFromDOM(host.querySelector<HTMLElement>('.cm-editor')!)!
  await act(() => editor.dispatch({ selection: { anchor: editor.state.doc.line(3).from, head: 2 } }))
  await openEditorMenu(editor.contentDOM)
  await act(() => menuItem('复制引用').click())
  const reference = 'src/my notes.md#L1-L2'
  expect(copyText).toHaveBeenCalledExactlyOnceWith(reference)
  expect(useTargets.getState().notice).toBe('已复制引用')
  expect(useDock.getState().view).toBe('files')

  await openEditorMenu(editor.contentDOM)
  await act(() => menuItem('复制选中文字').click())
  expect(copyText).toHaveBeenLastCalledWith('rst\nsecond\n')

  await openEditorMenu(editor.contentDOM)
  await act(() => menuItem('添加到对话').click())
  const [mainArea, sideArea] = host.querySelectorAll('textarea')
  expect(useDock.getState().view).toBe('chat')
  expect(mainArea?.value).toBe(`已有草稿\n${reference}\n`)
  expect(document.activeElement).toBe(mainArea)
  expect(mainArea?.selectionStart).toBe(mainArea?.value.length)
  expect(sideArea?.value).toBe('侧聊草稿')

  const previewContent = '标题\r\n\r\n第一行\r\n第二行\r\n\r\n- **第三行**\r\n- 第四行'
  await act(() => {
    useFiles.setState({ tabs: [{ ...tab, content: previewContent, view: 'preview' }] })
    useDock.getState().setView('files')
  })
  const preview = host.querySelector('.qn-file-preview')!
  const paragraph = preview.querySelectorAll('p')[1]!
  const lastItem = preview.querySelectorAll('li')[1]!
  const text = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT).nextNode()!
  const nextText = document.createTreeWalker(lastItem, NodeFilter.SHOW_TEXT).nextNode()!
  window.getSelection()!.setBaseAndExtent(nextText, 0, text, '第一行\n'.length)
  await openEditorMenu(paragraph)
  expect(menuItem('复制路径')).toBeUndefined()
  await act(() => menuItem('添加到对话').click())
  expect(useDock.getState().view).toBe('chat')
  expect(mainArea?.value).toBe(`已有草稿\n${reference}\nsrc/my notes.md#L4-L6\n`)
  expect(document.activeElement).toBe(mainArea)
  expect(sideArea?.value).toBe('侧聊草稿')
  expect(onSend).not.toHaveBeenCalled()
})

it('只读源码按右键所在行生成引用，没有对话时仍可复制，空文件禁用引用', async () => {
  const cwd = '/work'
  const source = createTab({ kind: 'file', targetId: 'local', path: '/work/src/a.ts' }, 'read-only')
  const tab = { ...source, content: 'a\nb', status: 'ready' as const, truncated: true }
  useFiles.setState({ tabs: [tab], activeId: tab.id })
  await act(() => root.render(<TooltipProvider><FilePane primary scope={{ targetId: 'local', cwd }} /></TooltipProvider>))
  const editor = EditorView.findFromDOM(host.querySelector<HTMLElement>('.cm-editor')!)!
  expect(editor.state.readOnly).toBe(true)
  vi.spyOn(editor, 'documentTop', 'get').mockReturnValue(20)
  const block = editor.lineBlockAt(editor.state.doc.line(2).from)
  const lineAtHeight = vi.spyOn(editor, 'lineBlockAtHeight').mockReturnValue(block)
  const rowHeight = (block.top + block.bottom) / 2
  await openEditorMenu(editor.contentDOM, 20 + rowHeight)
  await act(() => menuItem('添加到对话').click())
  expect(useTargets.getState().notice).toBe('请先打开当前项目的对话')

  await openEditorMenu(editor.contentDOM, 20 + rowHeight)
  await act(() => menuItem('复制引用').click())
  expect(lineAtHeight).toHaveBeenLastCalledWith(rowHeight)
  expect(copyText).toHaveBeenCalledExactlyOnceWith('src/a.ts#L2')

  await openEditorMenu(editor.contentDOM, 20 + block.bottom + 20)
  expect(menuItem('复制引用').getAttribute('aria-disabled')).toBe('true')
  await act(() => document.querySelector('[role="menu"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))

  await act(() => useFiles.setState({ tabs: [{ ...tab, content: '' }] }))
  await openEditorMenu(editor.contentDOM, 20 + rowHeight)
  expect(menuItem('添加到对话').getAttribute('aria-disabled')).toBe('true')
  expect(menuItem('复制引用').getAttribute('aria-disabled')).toBe('true')
})

it.each(['main-target', 'side-target'])('沙箱报告在 %s 右侧打开并渲染 Markdown', async (targetId) => {
  const content = '# Test report'
  vi.mocked(serverCall).mockResolvedValue({
    path: '/mnt/data/test.md', content, size: content.length, mtimeMs: 1, offset: 0,
    length: content.length, encoding: 'utf8', truncated: false, binary: false,
  })
  useCodex.setState({ currentTargetId: 'main-target', currentCwd: '/workspace' })
  useDock.getState().setView('chat')
  const context = targetId === 'main-target' ? undefined : { targetId, cwd: '/side' }
  await act(() => root.render(<TooltipProvider>
    <MessageFileContext.Provider value={context}>
      <ReplyMarkdown text="[查看实测报告](sandbox:/mnt/data/test.md)" streaming={false} />
    </MessageFileContext.Provider>
    <FilePane />
  </TooltipProvider>))
  await act(() => host.querySelector<HTMLButtonElement>('[data-qn-tip="预览 /mnt/data/test.md"]')!.click())
  expect(serverCall).toHaveBeenCalledWith(targetId, 'fs.project.preview', { root: '/mnt/data', path: 'test.md' })
  expect(host.querySelector('.qn-file-preview h1')?.textContent).toBe('Test report')
  expect(useDock.getState().view).toBe('chat')
})

it('带行号的 Markdown 文件先显示预览，切换源码时仍定位指定行', async ({ onTestFinished }) => {
  // jsdom 不做排版，CodeMirror 在下一帧测量源码文字时需要 Range 的几何接口。
  Range.prototype.getClientRects = () => document.body.getClientRects()
  Range.prototype.getBoundingClientRect = () => new DOMRect()
  onTestFinished(() => {
    Reflect.deleteProperty(Range.prototype, 'getClientRects')
    Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
  })
  const path = '/repo/README.md'
  const content = '# 标题\n\n段落内容'
  vi.mocked(serverCall).mockResolvedValueOnce({
    path, content, encoding: 'utf8', mtimeMs: 1, size: content.length,
    offset: 0, length: content.length, truncated: false, binary: false,
  })
  await act(() => root.render(<TooltipProvider><FilePane /></TooltipProvider>))
  await act(() => openFile({ targetId: 'local', path, line: 3, column: 2 }))
  expect(host.querySelector('.qn-file-preview h1')?.textContent).toBe('标题')
  expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(host.querySelector('.qn-file-preview p'))
  await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="查看源码"]')!.click())
  expect(host.querySelector('.cm-editor')).not.toBeNull()
  const editor = EditorView.findFromDOM(host.querySelector<HTMLElement>('.cm-editor')!)!
  expect(editor.state.selection.main.head).toBe(editor.state.doc.line(3).from + 1)
  await act(() => openFile({ targetId: 'local', path }))
  expect(host.querySelector('.qn-file-preview h1')?.textContent).toBe('标题')
  expect(fileReads()).toHaveLength(1)
})

it('预览和源码视图均可复制全文，截断时说明，图片与差异不提供', async () => {
  const file = (path: string) => ({
    ...createTab({ kind: 'file', targetId: 'local', path }, path), content: '# 标题\n\n**正文**', status: 'ready' as const,
  })
  const tab = file('/repo/README.md')
  const show = (next: ReturnType<typeof createTab>) => act(() => useFiles.setState({ tabs: [next], activeId: next.id, open: true }))
  const button = () => host.querySelector<HTMLButtonElement>('button[aria-label="复制全文"]')
  await show(tab)
  await act(() => root.render(<TooltipProvider><FilePane /></TooltipProvider>))
  await act(() => button()!.click())
  expect(copyText).toHaveBeenLastCalledWith(tab.content)
  expect(useTargets.getState().notice).toBe('已复制全文')

  await show({ ...tab, view: 'source', content: '未保存的编辑', dirty: true })
  await act(() => button()!.click())
  expect(copyText).toHaveBeenLastCalledWith('未保存的编辑')

  await show({ ...tab, truncated: true })
  await act(() => button()!.click())
  expect(useTargets.getState().notice).toBe('文件未完整加载，仅复制了已加载的内容')

  await show({ ...tab, content: '' })
  expect(button()!.disabled).toBe(true)
  await show({ ...file('/repo/a.bin'), binary: true })
  expect(button()).toBeNull()
  await show(file('/repo/a.png'))
  expect(button()).toBeNull()
  await show({ ...createTab({ kind: 'diff', targetId: 'local', cwd: '/repo', path: 'a.ts' }, 'diff'), status: 'error' })
  expect(button()).toBeNull()
  expect(host.querySelector('button[aria-label="复制路径"]')).not.toBeNull()
  // 审阅标签对应整个目录，没有单个文件的路径可复制。
  await show(createTab({ kind: 'review', targetId: 'local', cwd: '/repo', chat: 'chat', files: [] }, 'review'))
  expect(host.querySelector('button[aria-label="复制路径"]')).toBeNull()
})

it('看图页可用工具栏、右键和 Ctrl+C 复制图片，并按原文件名和内容另存，未读完时不提供', async () => {
  const path = '/tmp/scratchpad/拓扑.svg'
  const tab = { ...createTab({ kind: 'file' as const, targetId: 'remote', path }, '拓扑.svg'), content: 'PHN2Zy8+', status: 'ready' as const }
  const copy = vi.spyOn(imageClipboard, 'copyImage').mockResolvedValue(true)
  const saved: [string, string][] = []
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    saved.push([this.download, this.href])
  })
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  const copied = (times: number) => {
    expect(copy).toHaveBeenCalledTimes(times)
    expect(copy.mock.lastCall![0].src).toBe('data:image/svg+xml;base64,PHN2Zy8+')
    expect(useTargets.getState().notice).toBe('已复制图片')
    useTargets.setState({ notice: null })
  }
  try {
    useFiles.setState({ tabs: [tab], activeId: tab.id, open: true })
    await act(() => root.render(<TooltipProvider><FilePane scope={{ targetId: 'remote', cwd: '/repo' }} /></TooltipProvider>))
    await act(async () => button('复制图片')!.click())
    copied(1)
    const region = host.querySelector('[aria-label="图片查看区域"]')!
    await act(async () => region.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true })))
    copied(2)
    await openEditorMenu(region)
    expect(menuItem('查看大图')).toBeUndefined()
    await act(async () => menuItem('复制图片').click())
    copied(3)
    await act(() => button('图片另存为…')!.click())
    await openEditorMenu(region)
    await act(() => menuItem('图片另存为…').click())
    expect(saved).toEqual(Array(2).fill(['拓扑.svg', 'data:image/svg+xml;base64,PHN2Zy8+']))

    await act(() => useFiles.setState({ tabs: [{ ...tab, truncated: true }] }))
    expect(button('复制图片')).toBeNull()
    expect(button('图片另存为…')).toBeNull()
  } finally {
    copy.mockRestore()
    click.mockRestore()
  }
})

it.each(['mmd', 'mermaid', 'md'])('文件预览会解析 %s 中的 Mermaid', async (extension) => {
  const path = '/repo/diagram.' + extension
  const request = { kind: 'file' as const, targetId: 'local', path }
  const code = 'graph LR\n A-->B'
  const content = extension === 'md' ? '```mermaid\n' + code + '\n```' : code
  const tab = { ...createTab(request, 'diagram'), content, status: 'ready' as const }
  const preview = await import('@qn/codex-client/browser/mermaidPreview')
  const draw = vi.spyOn(preview, 'observeMermaid').mockImplementation((_element, _code, update) => {
    update('data:image/svg+xml,test')
    return () => {}
  })
  try {
    expect(createTab({ ...request, line: 2 }, 'linked').view).toBe(extension === 'md' ? 'preview' : 'source')
    useFiles.setState({ tabs: [tab], activeId: tab.id, open: true })
    await act(() => root.render(<TooltipProvider><FilePane /></TooltipProvider>))
    expect(draw.mock.calls[0]?.[1].trim()).toBe(code)
    expect(host.querySelector('img[alt="Mermaid"]')).not.toBeNull()
  } finally {
    draw.mockRestore()
  }
})
