// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { MarkdownPreview } from './MarkdownPreview'

vi.mock('../workspace/serverCall', () => ({ onServerEvt: vi.fn(), serverCall: vi.fn() }))

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
const scrollIntoView = vi.fn()

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => { run(0); return 0 })
  Element.prototype.scrollIntoView = scrollIntoView
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  localStorage.clear()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  scrollIntoView.mockReset()
})

const render = (content: string) => act(() => root.render(<TooltipProvider>
  <MarkdownPreview content={content} targetId="local" cwd="/repo" onAddReference={() => true} onViewSource={() => {}} />
</TooltipProvider>))
const panel = () => host.querySelector('nav[aria-label="大纲"]')
const entries = (scope: ParentNode = panel()!) => [...scope.querySelectorAll<HTMLElement>('li button')]
const current = () => panel()!.querySelector('[aria-current="location"]')?.textContent
const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
const doc = '## 安装 `qn`\n\n```sh\n# 不是标题\n```\n\n#### 步骤\n\n## 安装 qn\n\n正文[^1]\n\n## 用法\n\n[^1]: 脚注'

/** jsdom 不排版，按滚动位置给标题指定坐标。 */
function layout(tops: number[]): HTMLElement {
  const preview = host.querySelector<HTMLElement>('.qn-file-preview')!
  Object.defineProperties(preview, { clientHeight: { value: 100 }, scrollHeight: { value: 1000 } })
  vi.spyOn(preview, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 100))
  preview.querySelectorAll<HTMLElement>('h2:not(.sr-only), h4').forEach((heading, index) => {
    vi.spyOn(heading, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, tops[index]! - preview.scrollTop, 100, 20))
  })
  return preview
}
const scrollTo = (preview: HTMLElement, top: number) => act(() => {
  preview.scrollTop = top
  preview.dispatchEvent(new Event('scroll'))
})

it('从渲染出的标题取大纲，忽略代码块和脚注标题，少于三个不显示，内容变化后更新', async () => {
  await render('# 一\n\n## 二\n\n```md\n# 三\n```')
  expect(panel()).toBeNull()
  expect(button('大纲')).toBeNull()
  await render(doc)
  expect(entries().map((item) => [item.textContent, item.style.paddingLeft])).toEqual([
    ['安装 qn', '8px'], ['步骤', '32px'], ['安装 qn', '8px'], ['用法', '8px'],
  ])
  await render('# 一\n\n# 二\n\n# 三')
  expect(entries().map((item) => item.textContent)).toEqual(['一', '二', '三'])
})

it('点击跳到同名标题中对应的一个，滚动时标出当前小节', async () => {
  await render(doc)
  const preview = layout([0, 200, 400, 950])
  await scrollTo(preview, 0)
  expect(current()).toBe('安装 qn')
  await scrollTo(preview, 180)
  expect(current()).toBe('步骤')
  await scrollTo(preview, 900)
  expect(current()).toBe('用法')

  scrollIntoView.mockImplementation(function (this: HTMLElement, options?: ScrollIntoViewOptions) {
    if (options?.block === 'start') preview.scrollTop = 900
  })
  await scrollTo(preview, 0)
  await act(() => entries()[2]!.click())
  expect(document.activeElement?.id).toBe('安装-qn-1')
  // 跳转后的滚动事件不改变点选的小节，之后的滚动恢复按位置计算。
  await scrollTo(preview, 900)
  expect(entries()[2]!.getAttribute('aria-current')).toBe('location')
  await scrollTo(preview, 850)
  expect(entries()[2]!.getAttribute('aria-current')).toBe('location')
  await scrollTo(preview, 180)
  expect(current()).toBe('步骤')
})

it('收起状态会记住，窄面板用弹层并在选中后关闭', async () => {
  await render(doc)
  await act(() => button('收起大纲')!.click())
  expect(panel()).toBeNull()
  await act(() => root.unmount())
  root = createRoot(host)
  await render(doc)
  expect(panel()).toBeNull()
  await act(() => button('显示大纲')!.click())
  expect(panel()).not.toBeNull()

  await act(() => button('大纲')!.click())
  const popover = document.querySelector('[data-qn-popover]')!
  expect(entries(popover)).toHaveLength(4)
  await act(async () => entries(popover)[3]!.click())
  expect(document.querySelector('[data-qn-popover]')).toBeNull()
  expect(document.activeElement?.id).toBe('用法')
})
