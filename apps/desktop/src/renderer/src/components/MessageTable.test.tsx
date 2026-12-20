// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import * as clipboard from '../lib/clipboard'
import { ReplyMarkdown } from './MessageMarkdown'
import { TooltipProvider } from './primitives'
import { SharedTooltip } from './SharedTooltip'

it('桌面 Markdown 表格可切换图表和数值列，展开时继续使用同一设置和原表数据', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const scrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const copy = vi.spyOn(clipboard, 'copyText').mockResolvedValue(true)
  const createUrl = vi.fn<(blob: Blob) => string>(() => 'blob:table')
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = createUrl
    static override revokeObjectURL = vi.fn()
  })
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    expect(this.download).toBe('table.csv')
  })
  const table = '| 月份 | 数量 | 比例 |\n| --- | ---: | ---: |\n| **一月** | 1,200 | 20% |\n| 二月 | -10 | 80% |'
  const click = (selector: string, scope: ParentNode = host) =>
    act(async () => scope.querySelector<HTMLElement>(selector)!.click())
  try {
    await act(() => root.render(<TooltipProvider><ReplyMarkdown text={table} streaming={false} /></TooltipProvider>))
    await click('button[aria-label="图表"]')
    expect(host.querySelector('svg[role="group"]')?.getAttribute('aria-label')).toBe('柱状图 · 月份 / 数量')
    expect(host.querySelectorAll('svg[role="group"] .qn-table-chart-bar')).toHaveLength(2)
    expect(host.querySelector('table')?.parentElement?.hidden).toBe(true)
    await click('button[aria-label="复制表格"]')
    expect(copy).toHaveBeenCalledWith('月份\t数量\t比例\n一月\t1,200\t20%\n二月\t-10\t80%', expect.any(HTMLElement))

    const pie = [...host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')].find((button) => button.textContent === '饼图')!
    await act(() => pie.click())
    expect(host.querySelector('.qn-table-chart [role="status"]')?.textContent).toContain('无法显示负数')
    expect(host.querySelector('table')?.parentElement?.hidden).toBe(false)

    const trigger = host.querySelector('[role="combobox"][aria-label="数值列"]')!
    await act(() => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent === '比例')!
    await act(() => option.click())
    expect(host.querySelector('svg[role="group"]')?.getAttribute('aria-label')).toBe('饼图 · 月份 / 比例')
    expect(host.querySelector('.qn-table-chart-legend')?.textContent).toContain('二月80% · 80%')

    await click('button[aria-label="展开表格"]')
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.querySelector('svg[role="group"]')?.getAttribute('aria-label')).toBe('饼图 · 月份 / 比例')
    await click('button[aria-label="下载 CSV"]', dialog)
    expect(download).toHaveBeenCalledOnce()
    expect(await createUrl.mock.calls[0]![0].text()).toBe('月份,数量,比例\r\n一月,"1,200",20%\r\n二月,-10,80%')
    await click('button[aria-label="图表"]', dialog)
    expect(dialog.querySelector('table td')?.textContent).toBe('一月')
  } finally {
    await act(() => root.unmount())
    host.remove()
    if (scrollIntoView) Object.defineProperty(Element.prototype, 'scrollIntoView', scrollIntoView)
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('桌面图表可勾选多列对比，图例带形状，悬停列出该类别的全部数值', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const table = '| 月份 | 收入 | 成本 | 利润率 |\n| --- | ---: | ---: | ---: |\n| 一月 | 1,200 | 900 | 25% |\n| 二月 | — | 800 | 30% |'
  const click = (element: Element) => act(async () => (element as HTMLElement).click())
  const type = (name: string) => [...host.querySelectorAll('button[aria-pressed]')].find((button) => button.textContent === name)!
  const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')]
  try {
    await act(() => root.render(<TooltipProvider><SharedTooltip /><ReplyMarkdown text={table} streaming={false} /></TooltipProvider>))
    await click(host.querySelector('button[aria-label="图表"]')!)
    const plot = () => host.querySelector('.qn-table-chart-axes > svg')!
    expect(plot().getAttribute('aria-label')).toBe('柱状图 · 月份 / 收入, 成本')
    expect(plot().querySelectorAll('.qn-table-chart-bar')).toHaveLength(3)
    expect(plot().querySelector('title')).toBeNull()
    expect([...host.querySelectorAll('.qn-table-chart-series li')].map((item) => item.textContent)).toEqual(['收入', '成本'])
    const shapes = [...host.querySelectorAll('.qn-table-chart-series path')].map((path) => path.getAttribute('d'))
    expect(new Set(shapes).size).toBe(2)
    expect(host.querySelector('.qn-table-chart')?.textContent).toContain('有 1 行共 1 个值无法绘制。')
    // 图例属于图表内容，复制为图片时要保留；只有设置区不进图。
    expect(host.querySelector('.qn-table-chart-series')?.closest('[data-image-skip]')).toBeNull()

    const category = plot().querySelectorAll('.qn-table-chart-category')[1]!
    expect(category.getAttribute('aria-label')).toBe('二月; 收入: —; 成本: 800')
    vi.useFakeTimers()
    category.getBoundingClientRect = () => new DOMRect(20, 60, 60, 190)
    await act(() => {
      category.querySelector('rect')!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
      vi.advanceTimersByTime(400)
    })
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('二月\n收入: —\n成本: 800')
    vi.useRealTimers()

    const trigger = host.querySelector('button[aria-label^="数值列"]')!
    await act(() => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(items().map((item) => [item.textContent, item.getAttribute('aria-checked')]))
      .toEqual([['收入', 'true'], ['成本', 'true'], ['利润率单位不同，选中后替换', 'false']])
    await click(items()[0]!)
    expect(plot().getAttribute('aria-label')).toBe('柱状图 · 月份 / 成本')
    expect(host.querySelector('.qn-table-chart-series')).toBeNull()
    await click(items()[0]!)
    await act(() => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))

    await click(type('饼图'))
    expect(host.querySelector('.qn-table-chart-pie svg')?.getAttribute('aria-label')).toBe('饼图 · 月份 / 收入')
    await click(type('折线图'))
    expect(plot().getAttribute('aria-label')).toBe('折线图 · 月份 / 收入, 成本')
    expect(plot().querySelectorAll('.qn-table-chart-line')).toHaveLength(2)
    expect(plot().querySelectorAll('.qn-table-chart-point')).toHaveLength(3)
  } finally {
    vi.useRealTimers()
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
