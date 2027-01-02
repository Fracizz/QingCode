// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HTML_FRAME_READY } from '@qn/codex-client'
import { ReplyItemContext } from '../../../../desktop/src/renderer/src/components/InlineHtmlFrame'
import { serverRpc } from '../client'
import { useMobilePreferences } from '../mobilePreferences'
import { FileActionsContext, Markdown, type FileActions } from './MessageMarkdown'

const build = vi.hoisted(() => ({ browser: true }))
vi.mock('../browserGateway', async (original) => ({
  ...await original<typeof import('../browserGateway')>(), get browserBuild() { return build.browser },
}))
vi.mock('../client', async (original) => ({ ...await original<typeof import('../client')>(), serverRpc: vi.fn() }))
vi.mock('../projectApi', async (original) => ({ ...await original<typeof import('../projectApi')>(), projectConnection: () => ({ id: 'desktop' }) }))

const TEXT = '说明\n\n[安装界面](</tmp/page.html> "inline")'
const thread = { agent: 'codex' as const, threadId: 'thread' }
const reply = { ...thread, itemId: 'item' }
let host: HTMLDivElement
let root: Root
const openFile = vi.fn()

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  build.browser = true
  openFile.mockReset()
  const content = '<h1>标题</h1><script>run()</script>'
  vi.mocked(serverRpc).mockReset().mockResolvedValue({
    path: '/tmp/page.html', content, size: content.length, mtimeMs: 1, offset: 0, length: content.length,
    encoding: 'utf8', truncated: false, binary: false,
  })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useMobilePreferences.setState({ showInlineHtml: true })
  vi.unstubAllGlobals()
})

const show = (streaming = false, actions: Partial<FileActions> = {}) => act(async () => root.render(
  <FileActionsContext.Provider value={{ cwd: '/repo', page: { targetId: 'ssh', thread }, openFile, openDiff: vi.fn(), ...actions }}>
    <ReplyItemContext.Provider value="item"><Markdown text={TEXT} streaming={streaming} /></ReplyItemContext.Provider>
  </FileActionsContext.Provider>))

it('手机浏览器在隔离框架里直接显示，读取时附上所在回复', async () => {
  await show(true)
  expect(host.querySelector('iframe')).toBeNull()
  expect(serverRpc).not.toHaveBeenCalled()
  await show()
  expect(serverRpc).toHaveBeenCalledWith({ id: 'desktop' }, {
    targetId: 'ssh', method: 'fs.read', params: expect.objectContaining({ path: '/tmp/page.html', reply }),
  })
  const frame = host.querySelector('iframe')!
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
  expect(frame.getAttribute('src')).toBe('/web/html-preview')
  const port = { postMessage: vi.fn(), close: vi.fn() }
  await act(() => void window.dispatchEvent(new MessageEvent('message', {
    data: HTML_FRAME_READY, source: frame.contentWindow, origin: 'null', ports: [port as unknown as MessagePort],
  })))
  expect(port.postMessage.mock.calls[0]![0]).toContain("default-src 'none'")
  // 文件操作更新不能让页面重新加载。
  await show(false, { skillPath: () => undefined })
  expect(host.querySelector('iframe')).toBe(frame)
})

it.each(['Android', '关闭设置'])('%s 显示卡片，不在主页面运行脚本', async (mode) => {
  if (mode === 'Android') build.browser = false
  else useMobilePreferences.setState({ showInlineHtml: false })
  await show()
  expect(host.querySelector('iframe')).toBeNull()
  expect(serverRpc).not.toHaveBeenCalled()
  const card = host.querySelector('button')!
  expect(card.textContent).toBe('安装界面')
  await act(() => card.click())
  expect(openFile).toHaveBeenCalledExactlyOnceWith({ path: '/tmp/page.html', reply })
})

it('读取失败时保留可以点开的卡片并说明原因', async () => {
  vi.mocked(serverRpc).mockRejectedValue(new Error('文件不存在'))
  await show()
  expect(host.querySelector('[role=status]')?.textContent).toBe('文件不存在')
  expect(host.querySelector('button')?.textContent).toBe('安装界面')
})
