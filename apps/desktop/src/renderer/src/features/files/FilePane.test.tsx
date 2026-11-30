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
import { useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { useTargets } from '../../store/targets'
import { serverCall } from '../workspace/serverCall'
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
  useFiles.getState().closeAll()
  useCodex.setState(initialChat, true)
  useTargets.setState(initialTarget, true)
  useDock.setState(initialDock, true)
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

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

  await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="查看源码"]')!.click())
  expect(host.querySelector('iframe')).toBeNull()
  expect(host.querySelector('.cm-editor')).not.toBeNull()
  await act(() => links[0]!.click())
  expect(host.querySelector('iframe')).not.toBeNull()
  expect(useFiles.getState().tabs).toHaveLength(1)
})

it.each([
  ['codex', 'local', '/work', '/work/src/my notes.md'],
  ['claude', 'ssh-linux', '/work', '/work/src/my notes.md'],
  ['pi', 'ssh-windows', 'C:\\work', 'C:\\work\\src\\my notes.md'],
] as const)('从文件管理器追加行引用到 %s 主对话，保留草稿并聚焦', async (agent, targetId, cwd, path) => {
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
