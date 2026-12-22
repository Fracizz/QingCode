// @vitest-environment jsdom
import { EditorView } from '@codemirror/view'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SharedTooltip } from '../../components/SharedTooltip'
import { TooltipProvider } from '../../components/primitives'
import { serverCall } from '../workspace/serverCall'
import { FilePane } from './FilePane'
import { createTab, type Tab } from './filesModel'
import { useFiles } from './filesStore'

vi.mock('../workspace/serverCall', () => ({ onServerEvt: vi.fn(), serverCall: vi.fn() }))

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Element.prototype.scrollIntoView = vi.fn()
  // jsdom 不做排版，CodeMirror 在下一帧测量源码文字时需要 Range 的几何接口。
  Range.prototype.getClientRects ??= () => document.body.getClientRects()
  Range.prototype.getBoundingClientRect ??= () => new DOMRect()
  vi.mocked(serverCall).mockRejectedValue(Object.assign(new Error(), { code: 'not_repo' }))
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useFiles.getState().closeAll()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

async function open(path: string, content: string, patch: Partial<Tab> = {}): Promise<void> {
  const tab = { ...createTab({ kind: 'file', targetId: 'local', path }, path), content, savedText: content, status: 'ready' as const, ...patch }
  await act(async () => useFiles.setState({ tabs: [tab], activeId: tab.id, open: true }))
  await act(async () => root.render(<TooltipProvider><FilePane /><SharedTooltip /></TooltipProvider>))
}
const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
const byText = (text: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === text)
const table = () => [...host.querySelectorAll('tr')].map((row) => [...row.children].map((cell) => cell.textContent))

describe('CSV 表格', () => {
  it('默认显示表格并补齐列数，切到源码编辑后表格跟随未保存的内容', async () => {
    await open('/repo/data.csv', 'name,note\n张三,"a,b",多出的列\n\n')
    expect(table()).toEqual([['1', 'name', 'note', ''], ['2', '张三', 'a,b', '多出的列'], ['3', '', '', '']])
    expect(button('在文件中查找（Ctrl+F）')).toBeNull()

    await act(async () => button('查看源码')!.click())
    const editor = EditorView.findFromDOM(host.querySelector<HTMLElement>('.cm-editor')!)!
    await act(async () => editor.dispatch({ changes: { from: 0, to: 4, insert: '姓名' } }))
    await act(async () => button('表格视图')!.click())
    expect(table()[0]).toEqual(['1', '姓名', 'note', ''])
  })

  it('分批挂载，滚到底或点按钮继续显示，未完整加载时说明范围', async () => {
    const content = ['id', ...Array.from({ length: 450 }, (_, index) => index + 1)].join('\n')
    await open('/repo/big.tsv', content, { truncated: true, loadedBytes: 100 })
    const count = () => host.querySelectorAll('tbody tr').length
    expect(count()).toBe(200)
    expect(host.textContent).toContain('仅显示前 2 MiB，表格只包含已加载的内容')
    expect(byText('加载更多')).toBeDefined()
    await act(() => byText('还有 250 行，继续显示')!.click())
    expect(count()).toBe(400)
    await act(() => host.querySelector('[role="region"]')!.dispatchEvent(new Event('scroll')))
    expect(count()).toBe(450)
    expect(host.querySelector('tbody tr:last-child')?.textContent).toBe('451450')
  })

  it('列很多时减少每批行数', async () => {
    const row = Array.from({ length: 500 }, (_, index) => index).join(',')
    await open('/repo/wide.csv', Array(100).fill(row).join('\n'))
    expect(host.querySelectorAll('tbody tr')).toHaveLength(20)
  })

  it('列数过多时只挂载前一部分并说明', async () => {
    await open('/repo/wide.csv', Array.from({ length: 50_000 }, (_, index) => index).join(','))
    expect(host.querySelectorAll('thead th')).toHaveLength(1001)
    expect(host.textContent).toContain('共 50000 列，仅显示前 1000 列，其余请查看源码')
  })

  it('显示不全的单元格悬停后给出全文', async () => {
    vi.useFakeTimers()
    const long = '很长的内容'.repeat(300)
    await open('/repo/a.csv', `a,b\n${long},短`)
    const [clipped, short] = host.querySelectorAll<HTMLElement>('tbody td')
    expect(clipped!.textContent!.length).toBeLessThan(long.length)
    Object.defineProperty(clipped, 'scrollWidth', { value: 500 })
    const hover = async (element: Element) => {
      await act(async () => {
        document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
        element.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
        vi.advanceTimersByTime(500)
      })
      return document.querySelector('[role="tooltip"]')?.textContent
    }
    expect(await hover(clipped!)).toBe(long)
    expect(await hover(short!)).toBeUndefined()
  })

  it('空文件有说明，读取失败时不显示空表格', async () => {
    await open('/repo/empty.csv', '')
    expect(host.textContent).toContain('文件是空的')
    await open('/repo/empty.csv', '', { status: 'error', error: '文件不存在' })
    expect(host.textContent).toContain('文件不存在')
    expect(host.textContent).not.toContain('文件是空的')
  })
})

describe('JSON 树形视图', () => {
  const rows = () => [...host.querySelectorAll<HTMLElement>('[role="treeitem"]')]
  const row = (text: string) => rows().find((item) => item.textContent?.startsWith(text))!
  const active = () => document.getElementById(host.querySelector('[role="tree"]')!.getAttribute('aria-activedescendant')!)?.textContent
  const press = (key: string) => act(async () => {
    host.querySelector('[role="tree"]')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })

  it('默认源码，切换后按原文显示大整数，可折叠，并跟随未保存的编辑', async () => {
    await open('/repo/a.json', '{"id":9007199254740993,"nested":{"list":[1.50,"x\\n中"]},"empty":{},"on":true,"none":null}')
    expect(host.querySelector('.cm-editor')).not.toBeNull()
    await act(async () => button('树形视图')!.click())
    expect(rows().map((item) => item.textContent)).toEqual([
      '{ } 5 项', 'id9007199254740993', 'nested{ } 1 项', 'list[ ] 2 项', 'empty{ } 0 项', 'ontrue', 'nonenull',
    ])
    expect(row('empty').hasAttribute('aria-expanded')).toBe(false)
    await act(() => row('list').click())
    expect(rows().map((item) => item.textContent)).toEqual(expect.arrayContaining(['01.50', '1"x\\n中"']))
    await act(() => row('nested').click())
    expect(row('list')).toBeUndefined()

    await act(() => useFiles.getState().edit('/repo/a.json', '{"changed":1}'))
    expect(rows().map((item) => item.textContent)).toEqual(['{ } 1 项', 'changed1'])
  })

  it('键盘可移动、展开和收起', async () => {
    await open('/repo/a.json', '{"a":{"b":[1]},"c":2}', { view: 'preview' })
    await press('ArrowDown')
    await press('ArrowDown')
    expect(active()).toBe('b[ ] 1 项')
    await press('ArrowRight')
    await press('ArrowRight')
    expect(active()).toBe('01')
    await press('ArrowLeft')
    await press('ArrowLeft')
    expect(row('b').getAttribute('aria-expanded')).toBe('false')
    await press('Enter')
    expect(row('b').getAttribute('aria-expanded')).toBe('true')
    await press('End')
    expect(active()).toBe('c2')
    await press('Home')
    await press(' ')
    expect(rows()).toHaveLength(1)
  })

  it('大数组分批显示，继续显示后选中新的第一项', async () => {
    await open('/repo/a.json', JSON.stringify(Array.from({ length: 250 }, (_, index) => ({ index }))), { view: 'preview' })
    expect(rows()).toHaveLength(102)
    expect(row('0{').getAttribute('aria-expanded')).toBe('false')
    await act(() => row('还有 150 项').click())
    expect(rows()).toHaveLength(202)
    expect(active()).toBe('100{ } 1 项')
  })

  it.each([
    ['注释', '{\n// x\n"a":1}', '第 2 行有注释，树形视图只支持标准 JSON', {}],
    ['语法错误', '{"a":}', '第 1 行第 6 列不是有效的 JSON，无法显示树形视图', {}],
    ['空文件', ' \n', '文件是空的', {}],
    ['未完整加载', '{"a":', '文件尚未完整加载，全部加载后才能显示树形视图', { truncated: true }],
  ])('%s时说明原因并可回到源码', async (_name, content, message, patch) => {
    await open('/repo/a.json', content, { view: 'preview', ...patch })
    expect(host.querySelector('[role="status"]')?.textContent).toBe(message)
    await act(async () => byText('查看源码')!.click())
    expect(host.querySelector('.cm-editor')).not.toBeNull()
  })

  it('JSON Lines 每行一条，未完整加载时仍显示已加载的记录', async () => {
    await open('/repo/a.jsonl', '{"a":1}\n\n{"a":2}\n{"a":', { view: 'preview', truncated: true })
    expect(rows().map((item) => item.textContent)).toEqual(['[ ] 2 项', '1{ } 1 项', 'a1', '3{ } 1 项', 'a2'])
    expect(host.textContent).toContain('树形视图只包含已加载的内容')
  })

  it('JSON Lines 里写了一半的行标出并显示原文，其他行照常', async () => {
    await open('/repo/a.jsonl', '{"a":1}\n{"a":', { view: 'preview' })
    expect(rows().map((item) => item.textContent)).toEqual(['[ ] 2 项', '1{ } 1 项', 'a1', '2不是有效的 JSON{"a":'])
  })
})

it('SVG 文件首次读取失败只显示读取错误和重试，不出现二进制提示', async () => {
  await open('/repo/cli-flow.svg', '', { status: 'error', error: '文件不存在' })
  expect(host.textContent).toContain('文件不存在')
  expect(byText('重试')).toBeDefined()
  expect(host.textContent).not.toContain('二进制文件')
})
