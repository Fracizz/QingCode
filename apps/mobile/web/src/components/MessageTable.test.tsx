// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import * as clipboard from '../clipboard'
import { Markdown } from './MessageMarkdown'

it('手机 Markdown 表格可切换类别列和折线图，全屏内仍可复制并返回原表', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const dialogPrototype = HTMLDialogElement.prototype
  const dialogMethods = Object.getOwnPropertyDescriptors(dialogPrototype)
  Object.defineProperties(dialogPrototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const copy = vi.spyOn(clipboard, 'copyWithFeedback').mockResolvedValue(true)
  const table = '| 月份 | 地区 | 数量 |\n| --- | --- | ---: |\n| 一月 | 东部沿海地区华东 | 20 |\n| 二月 | 华北 | — |\n| 三月 | 华南 | 60 |'
  const click = (selector: string, scope: ParentNode = host) =>
    act(async () => scope.querySelector<HTMLElement>(selector)!.click())
  try {
    await act(() => root.render(<Markdown text={table} streaming={false} />))
    await click('button[aria-label="图表"]')
    const category = host.querySelector<HTMLSelectElement>('select[aria-label="类别列"]')!
    const line = [...host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')].find((button) => button.textContent === '折线图')!
    await act(() => {
      category.value = '1'
      category.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(() => line.click())
    const plot = host.querySelector('.qn-table-chart-axes > svg')!
    expect(plot.getAttribute('aria-label')).toBe('折线图 · 地区 / 数量')
    expect(plot.querySelector('.qn-table-chart-line')?.getAttribute('d')?.match(/M/g)).toHaveLength(2)
    expect(plot.querySelectorAll('.qn-table-chart-point')).toHaveLength(2)
    expect(plot.textContent).toContain('华北')
    const point = plot.querySelector('.qn-table-chart-category')
    expect(point?.querySelector('text')?.textContent).toBe('东部…华东')
    expect(point?.getAttribute('aria-label')).toBe('东部沿海地区华东; 数量: 20')
    expect(plot.querySelector('title')).toBeNull()

    await click('button[aria-label="展开表格"]')
    const dialog = host.querySelector('dialog[open]')!
    expect(dialog.querySelector('.qn-table-chart-axes > svg')?.getAttribute('aria-label')).toBe('折线图 · 地区 / 数量')
    await click('button[aria-label="复制表格"]', dialog)
    expect(copy).toHaveBeenCalledWith('月份\t地区\t数量\n一月\t东部沿海地区华东\t20\n二月\t华北\t—\n三月\t华南\t60', { from: expect.any(HTMLElement) })
    await click('button[aria-label="图表"]', dialog)
    expect(dialog.querySelectorAll('table tbody tr')).toHaveLength(3)
    await click('button[aria-label="关闭"]', dialog)
    expect(host.querySelector('dialog')).toBeNull()
    expect(host.querySelector('table')?.parentElement?.hidden).toBe(false)
  } finally {
    await act(() => root.unmount())
    host.remove()
    for (const key of ['showModal', 'close'] as const) {
      const descriptor = dialogMethods[key]
      if (descriptor) Object.defineProperty(dialogPrototype, key, descriptor)
      else Reflect.deleteProperty(dialogPrototype, key)
    }
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('手机图表用可点标签增减列，点按类别后列出各列数值，从饼图切回恢复多列', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const table = '| 月份 | 收入 | 成本 | 利润率 |\n| --- | ---: | ---: | ---: |\n| 一月 | 1,200 | 900 | 25% |\n| 二月 | — | 800 | 30% |'
  const click = (element: Element) => act(async () => { element.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  const button = (name: string) => [...host.querySelectorAll('button[aria-pressed]')].find((item) => item.textContent === name)!
  const pressed = () => [...host.querySelectorAll('.qn-table-chart-options button')].map((item) => item.getAttribute('aria-pressed'))
  try {
    await act(() => root.render(<Markdown text={table} streaming={false} />))
    await click(host.querySelector('button[aria-label="图表"]')!)
    const readout = () => host.querySelector('.qn-table-chart-readout')!
    expect(pressed()).toEqual(['true', 'true', 'false'])
    expect(readout().textContent).toBe('点按图表查看数值收入成本')
    await click(host.querySelectorAll('.qn-table-chart-category')[1]!)
    expect([...readout().querySelectorAll('div, li')].map((item) => item.textContent)).toEqual(['二月', '收入—', '成本800'])
    expect(host.querySelector('.qn-table-chart')?.textContent).toContain('单位不同的列会替换当前选择。')

    await click(button('饼图'))
    expect(pressed()).toEqual(['true', 'false', 'false'])
    await click(button('利润率'))
    expect(host.querySelector('.qn-table-chart-pie svg')?.getAttribute('aria-label')).toBe('饼图 · 月份 / 利润率')
    await click(button('柱状图'))
    expect(pressed()).toEqual(['true', 'true', 'false'])
    await click(button('利润率'))
    expect(pressed()).toEqual(['false', 'false', 'true'])
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
