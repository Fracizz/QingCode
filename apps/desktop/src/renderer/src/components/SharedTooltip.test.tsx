// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SharedTooltip } from './SharedTooltip'
import { Tip, TooltipProvider } from './primitives'

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 30, 250, 24))
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const tooltip = () => document.querySelector<HTMLElement>('[role="tooltip"]')
const render = (children: ReactNode) => act(() => root.render(<><SharedTooltip />{children}</>))

it('悬停后只显示当前项的提示，并允许指针移入浮层阅读', async () => {
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(100)
  await render(<div>
    <button data-qn-tip="/repo/first" data-qn-tip-align="start"><span>第一项</span></button>
    <button data-qn-tip="/repo/second"><span>第二项</span></button>
    <span title="外部原生提示">无组件提示</span>
  </div>)
  const [first, second] = host.querySelectorAll('button span')
  const move = (from: Element, to: Element) => {
    from.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: to }))
    to.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, relatedTarget: from }))
  }

  await act(() => {
    first!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
    vi.advanceTimersByTime(399)
  })
  expect(tooltip()).toBeNull()
  await act(() => { vi.advanceTimersByTime(1) })
  expect(tooltip()?.textContent).toBe('/repo/first')
  expect(tooltip()?.style.left).toBe('20px')

  await act(() => {
    move(first!, tooltip()!)
    vi.advanceTimersByTime(500)
  })
  expect(tooltip()?.textContent).toBe('/repo/first')
  await act(() => tooltip()?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })))
  expect(tooltip()?.textContent).toBe('/repo/first')

  await act(() => {
    move(tooltip()!, second!)
    vi.advanceTimersByTime(400)
  })
  expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(1)
  expect(tooltip()?.textContent).toBe('/repo/second')
  expect(tooltip()?.style.left).toBe('95px')
  await act(() => second!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })))
  expect(tooltip()).toBeNull()
  expect(host.querySelector('[title]')?.getAttribute('title')).toBe('外部原生提示')
})

it('紧凑预览保留完整长文本并限制滚动区域的高度', async () => {
  const body = '排队消息正文\n'.repeat(200)
  await render(<span data-qn-tip={body} data-qn-tip-size="compact">排队消息</span>)
  await act(() => {
    host.querySelector('span')?.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
    vi.advanceTimersByTime(400)
  })
  expect(tooltip()?.textContent).toBe(body)
  expect(tooltip()?.style.maxHeight).toContain('min(12rem, 25vh,')
  expect(tooltip()?.classList.contains('overflow-auto')).toBe(true)
})

it.each(['工具按钮', '文件路径'])('%s的提示会避开原生窗口按钮所在的标题栏', async (kind) => {
  const label = '下载远程磁盘文件到本机'
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.tagName === 'BUTTON' ? new DOMRect(760, 45, 24, 24) : new DOMRect()
  })
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(210)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(24)

  await render(kind === '工具按钮'
    ? <TooltipProvider><Tip label={label}><button>下载</button></Tip></TooltipProvider>
    : <button data-qn-tip={label}>下载</button>)
  await act(() => host.querySelector('button')!.focus())

  expect(tooltip()?.textContent).toBe(label)
  expect(tooltip()?.closest('[data-side]')?.getAttribute('data-side')).toBe('bottom')
})

it('键盘聚焦文件树时跟随活动行，并在 Esc 后恢复原有的无障碍描述', async () => {
  const tree = (id: string) => <div role="tree" tabIndex={0} aria-activedescendant={id} aria-describedby="tree-help">
    <div id="one" role="treeitem" data-qn-tip="/repo/one">one</div>
    <div id="two" role="treeitem" data-qn-tip="/repo/two">two</div>
  </div>
  await render(tree('one'))
  const focused = host.querySelector<HTMLElement>('[role="tree"]')!
  await act(() => focused.focus())
  expect(tooltip()?.textContent).toBe('/repo/one')
  expect(focused.getAttribute('aria-describedby')).toBe(`tree-help ${tooltip()?.id}`)

  await render(tree('two'))
  expect(tooltip()?.textContent).toBe('/repo/two')
  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  await act(() => focused.dispatchEvent(escape))
  expect(escape.defaultPrevented).toBe(true)
  expect(tooltip()).toBeNull()
  expect(focused.getAttribute('aria-describedby')).toBe('tree-help')
  expect(document.activeElement).toBe(focused)
})

it('原生对话框内的提示收起时保留 Esc 的默认行为', async () => {
  await render(<dialog open><button data-qn-tip="关闭图片预览">关闭</button></dialog>)
  const button = host.querySelector('button')!
  await act(() => button.focus())
  expect(tooltip()?.textContent).toBe('关闭图片预览')

  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  await act(() => document.dispatchEvent(escape))
  expect(escape.defaultPrevented).toBe(false)
  expect(tooltip()).toBeNull()
})

it('普通控件的 Tip 和共享列表提示互相收起', async () => {
  await render(<TooltipProvider>
    <Tip label="连接详情"><button>连接</button></Tip>
    <button data-qn-tip="/repo/project">项目</button>
  </TooltipProvider>)
  const [connection, project] = host.querySelectorAll('button')
  await act(() => connection!.focus())
  expect(tooltip()?.textContent).toBe('连接详情')

  await act(() => {
    project!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
    vi.advanceTimersByTime(400)
  })
  expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(1)
  expect(tooltip()?.textContent).toBe('/repo/project')

  await act(() => {
    connection!.blur()
    connection!.focus()
  })
  expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(1)
  expect(tooltip()?.textContent).toBe('连接详情')
})

it('触发按钮隐藏后收起提示，不留在窗口左上角', async () => {
  const callbacks = new Set<() => void>()
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: () => void) {}
    observe() { callbacks.add(this.callback) }
    unobserve() {}
    disconnect() { callbacks.delete(this.callback) }
  })
  const rects = vi.spyOn(HTMLElement.prototype, 'getClientRects')
    .mockReturnValue([new DOMRect(20, 30, 24, 24)] as unknown as DOMRectList)
  // 浮层定位库也会注册尺寸监听，并读取回调参数。
  const resize = () => act(() => { for (const callback of [...callbacks]) (callback as (entries: unknown[]) => void)([]) })
  await render(<TooltipProvider><Tip label="置顶"><button>置顶</button></Tip></TooltipProvider>)
  await act(() => host.querySelector('button')!.focus())
  await resize()
  expect(tooltip()?.textContent).toBe('置顶')

  rects.mockReturnValue([] as unknown as DOMRectList)
  await resize()
  expect(tooltip()).toBeNull()
})
