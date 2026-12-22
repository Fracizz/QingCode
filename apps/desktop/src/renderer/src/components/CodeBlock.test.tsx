// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as clipboard from '../lib/clipboard'
import { prepareMessageImage } from '../lib/messageImage'
import { highlightTokens } from '../lib/shiki'
import { CodeBlock } from './CodeBlock'

vi.mock('../lib/shiki', () => ({ highlightTokens: vi.fn() }))

let host: HTMLDivElement
let root: Root
const tokens = (text: string) => [[{ content: text, offset: 0, variants: {} }]]

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.mocked(highlightTokens).mockImplementation(async (text) => tokens(text))
  host = document.body.appendChild(document.createElement('div'))
  host.className = 'qn-chat-selection'
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

function observe() {
  let notify!: (visible: boolean) => void
  const disconnect = vi.fn()
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void, options: IntersectionObserverInit) {
      expect(options.root).toBe(host)
      expect(options.rootMargin).toBe('200px')
      notify = (isIntersecting) => callback([{ isIntersecting }])
    }
    observe() {}
    disconnect = disconnect
  })
  return { notify: (visible: boolean) => notify(visible), disconnect }
}

it('离屏时显示并复制原文，接近视口后只高亮一次', async () => {
  const observer = observe()
  const copy = vi.spyOn(clipboard, 'copyText').mockResolvedValue(true)
  await act(() => root.render(<CodeBlock code={'hello\n'} lang="js" />))
  observer.notify(false)
  expect(host.querySelector('pre')?.textContent).toBe('hello')
  await act(async () => host.querySelector('button')!.click())
  expect(copy).toHaveBeenCalledWith('hello')
  expect(highlightTokens).not.toHaveBeenCalled()
  await act(async () => observer.notify(true))
  observer.notify(true)
  expect(highlightTokens).toHaveBeenCalledExactlyOnceWith('hello', 'js')
  expect(observer.disconnect).toHaveBeenCalled()
  expect(host.querySelector('.qn-tk')?.textContent).toBe('hello')
})

it('整条消息导出触发离屏代码高亮，等待代码和图表都就绪', async () => {
  observe()
  await act(() => root.render(<CodeBlock code="sample" lang="js" />))
  const diagram = host.appendChild(document.createElement('div'))
  diagram.dataset.mermaidPending = 'true'
  const draw = vi.fn()
  diagram.addEventListener('qn-draw-mermaid', draw)
  let ready!: Promise<void>
  const done = vi.fn()
  await act(async () => { ready = prepareMessageImage(host).then(done) })
  expect(draw).toHaveBeenCalledOnce()
  expect(host.querySelector('.qn-tk')?.textContent).toBe('sample')
  expect(done).not.toHaveBeenCalled()
  delete diagram.dataset.mermaidPending
  await ready
  expect(done).toHaveBeenCalledOnce()
})

it('刚打开就导出时，等待 Markdown 解析后挂载的离屏代码高亮', async () => {
  observe()
  await act(() => root.render(<div data-markdown-pending>sample</div>))
  const done = vi.fn()
  const ready = prepareMessageImage(host).then(done)
  await act(async () => {})
  expect(done).not.toHaveBeenCalled()
  await act(async () => root.render(<CodeBlock code="sample" lang="js" />))
  await ready
  expect(host.querySelector('.qn-tk')?.textContent).toBe('sample')
})

it('没有观察器时正常着色，旧代码的迟到结果、流式和高亮失败均保留当前原文', async () => {
  vi.stubGlobal('IntersectionObserver', undefined)
  let finish!: (result: ReturnType<typeof tokens>) => void
  vi.mocked(highlightTokens).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    .mockRejectedValueOnce(new Error('unavailable'))
  const show = (code: string, streaming = false) => act(async () => root.render(
    <CodeBlock code={code} streaming={streaming} lang="js" />,
  ))
  await show('old')
  await show('live', true)
  await act(async () => finish(tokens('old')))
  expect(host.querySelector('pre')?.textContent).toBe('live')
  expect(highlightTokens).toHaveBeenCalledOnce()
  await show('new')
  expect(host.querySelector('pre')?.textContent).toBe('new')
  expect(host.querySelector('[data-code-pending]')).toBeNull()
  await show('final')
  expect(host.querySelector('.qn-tk')?.textContent).toBe('final')
})
