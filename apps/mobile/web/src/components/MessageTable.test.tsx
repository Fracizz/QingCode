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
    const plot = host.querySelector('svg[role="img"]')!
    expect(plot.getAttribute('aria-label')).toBe('折线图 · 地区 / 数量')
    expect(plot.querySelector('path')?.getAttribute('d')?.match(/M/g)).toHaveLength(2)
    expect(plot.querySelectorAll('circle')).toHaveLength(2)
    expect(plot.textContent).toContain('华北')
    const point = plot.querySelector('g:has(title)')
    expect(point?.querySelector('text')?.textContent).toBe('东部…华东')
    expect(point?.querySelector('title')?.textContent).toBe('东部沿海地区华东: 20')

    await click('button[aria-label="展开表格"]')
    const dialog = host.querySelector('dialog[open]')!
    expect(dialog.querySelector('svg[role="img"]')?.getAttribute('aria-label')).toBe('折线图 · 地区 / 数量')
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
