// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HTML_FRAME_READY } from '@qn/codex-client'
import { INLINE_HTML_SIZE } from '@qn/codex-client/browser/htmlPreview'
import { useSettings } from '../features/settings'
import { serverCall } from '../features/workspace/serverCall'
import { ReplyItemContext } from './InlineHtmlFrame'
import { ReplyMarkdown } from './MessageMarkdown'
import { TooltipProvider } from './primitives'
import { MessageFileContext } from './useMessageFileContext'

vi.mock('../features/workspace/serverCall', () => ({ serverCall: vi.fn(), onServerEvt: vi.fn(() => () => {}) }))

const TEXT = '说明\n\n[安装界面](</tmp/page.html> "inline")\n\n结尾'
const settings = useSettings.getState().settings
let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('qn', {})
  const content = '<h1>标题</h1><script>run()</script><script src="https://cdn.example/x.js"></script>'
  vi.mocked(serverCall).mockReset().mockResolvedValue({
    path: '/tmp/page.html', content, size: content.length, mtimeMs: 1, offset: 0, length: content.length,
    encoding: 'utf8', truncated: false, binary: false,
  } as never)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useSettings.setState({ settings })
  vi.unstubAllGlobals()
})

const show = (streaming = false) => act(async () => root.render(<TooltipProvider>
  <MessageFileContext.Provider value={{ targetId: 'ssh', cwd: '/repo' }}><ReplyMarkdown text={TEXT} streaming={streaming} /></MessageFileContext.Provider>
</TooltipProvider>))

it('在隔离框架里显示页面，高度随内容变化', async () => {
  await show()
  expect(serverCall).toHaveBeenCalledWith('ssh', 'fs.read', expect.objectContaining({ path: '/tmp/page.html' }))
  const frame = host.querySelector('iframe')!
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
  expect(frame.getAttribute('src')).toBe('qn-html://page/')
  expect(frame.style.visibility).toBe('hidden')

  const port = { postMessage: vi.fn(), close: vi.fn() }
  const send = (data: unknown, source: unknown = frame.contentWindow, ports: unknown[] = []) => act(() => {
    const event = new MessageEvent('message', { data, origin: 'null', source: source as Window })
    Object.defineProperty(event, 'ports', { value: ports })
    window.dispatchEvent(event)
  })
  await send(HTML_FRAME_READY, window, [port])
  expect(port.postMessage).not.toHaveBeenCalled()
  await send(HTML_FRAME_READY, frame.contentWindow, [port])
  const page = port.postMessage.mock.calls[0]![0] as string
  expect(page).toContain('run()')
  expect(page).not.toContain('cdn.example')
  expect(page).toContain("default-src 'none'")

  await send({ type: INLINE_HTML_SIZE, height: 420 })
  expect(host.querySelector<HTMLElement>('[data-inline-html]')!.style.height).toBe('420px')
  expect(frame.style.visibility).toBe('visible')
})

it('关闭设置或仍在输出时只显示链接，不读取文件', async () => {
  await show(true)
  expect(host.querySelector('iframe')).toBeNull()
  useSettings.setState({ settings: { ...settings, general: { ...settings.general, inlineHtml: false } } })
  await show()
  expect(host.querySelector('iframe')).toBeNull()
  expect(host.textContent).toContain('安装界面')
  expect(serverCall).not.toHaveBeenCalled()
})

it('文件已不存在时保留链接并说明原因', async () => {
  vi.mocked(serverCall).mockRejectedValue(new Error('文件不存在'))
  await show()
  expect(host.querySelector('iframe')).toBeNull()
  expect(host.querySelector('[role=status]')?.textContent).toBe('文件不存在')
  expect(host.textContent).toContain('安装界面')
})

it('读取时附上所在回复，原文件已清理时显示副本并隐藏打开按钮', async () => {
  const render = (sourceMissing: boolean) => {
    vi.mocked(serverCall).mockResolvedValue({
      path: '/tmp/page.html', content: '<p>副本</p>', size: 1, mtimeMs: 1, offset: 0, length: 1,
      encoding: 'utf8', truncated: false, binary: false, sourceMissing,
    } as never)
    return act(async () => root.render(<TooltipProvider key={String(sourceMissing)}>
      <MessageFileContext.Provider value={{ targetId: 'ssh', cwd: '/repo', agent: 'claude', threadId: 'thread' }}>
        <ReplyItemContext.Provider value="item"><ReplyMarkdown text={TEXT} streaming={false} /></ReplyItemContext.Provider>
      </MessageFileContext.Provider>
    </TooltipProvider>))
  }
  await render(false)
  expect(serverCall).toHaveBeenCalledWith('ssh', 'fs.read', expect.objectContaining({
    path: '/tmp/page.html', reply: { agent: 'claude', threadId: 'thread', itemId: 'item' },
  }))
  expect(host.querySelector('[data-inline-html] button')).not.toBeNull()
  await render(true)
  expect(host.querySelector('iframe')).not.toBeNull()
  expect(host.querySelector('[data-inline-html] button')).toBeNull()
})
