// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FileChangeItem } from './MessageToolDetails'
import { PatchView } from './PatchView'
import { highlightTokens } from '../lib/shiki'
import { TooltipProvider } from './primitives'
import { MessageFileContext } from './useMessageFileContext'

vi.mock('../lib/shiki', () => ({ highlightTokens: vi.fn(async () => null) }))

let host: HTMLDivElement
let root: Root
const render = (node: ReactNode) => act(() => root.render(<TooltipProvider>{node}</TooltipProvider>))
const lines = (scope: ParentNode = host) => Array.from(scope.querySelectorAll('[data-diff-line]'), (line) => line.textContent)
const numbers = () => Array.from(host.querySelectorAll('.text-right'), (cell) => cell.textContent)

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const diff = '@@ -10,2 +10,3 @@ fn\n keep\n-const name = old\n+const name = fresh\n+\n@@ -30 +31 @@\n-gone\n+added line'

it('统一布局标出行内变化，只有真实行号才显示行号和 hunk 头', async () => {
  await render(<PatchView diff={diff} path="a.ts" numbered />)
  expect(lines()).toEqual(['@@ -10,2 +10,3 @@ fn', ' keep', '-const name = old', '+const name = fresh', '+', '@@ -30 +31 @@', '-gone', '+added line'])
  expect(numbers()).toEqual(['', '', '10', '10', '11', '', '', '11', '', '12', '', '', '30', '', '', '31'])
  expect(Array.from(host.querySelectorAll('.rounded-xs'), (mark) => mark.textContent)).toEqual(['old', 'fresh'])

  await render(<PatchView diff={diff} path="a.ts" />)
  expect(lines()).toEqual([' keep', '-const name = old', '+const name = fresh', '+', '-gone', '+added line'])
  expect(numbers()).toEqual([])
  expect(host.querySelectorAll('.border-dashed')).toHaveLength(1)
})

it('并排时左右配对，划选只作用于起始的一栏，右键不改变已有选区', async () => {
  await render(<PatchView diff={diff} path="a.ts" layout="side" numbered />)
  const side = (name: string) => Array.from(host.querySelectorAll<HTMLElement>(`[data-side=${name}]`))
  expect(side('left').map((cell) => lines(cell))).toEqual([[' keep'], ['-const name = old'], [], ['-gone']])
  expect(side('right').map((cell) => lines(cell))).toEqual([[' keep'], ['+const name = fresh'], ['+'], ['+added line']])

  const selecting = () => host.querySelector<HTMLElement>('[data-selecting]')?.dataset.selecting
  const press = (element: Element, button = 0) => act(() => { element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button })) })
  await press(side('left')[1]!)
  expect(selecting()).toBe('left')
  await press(side('right')[1]!, 2)
  expect(selecting()).toBe('left')
  await press(side('right')[1]!)
  expect(selecting()).toBe('right')
})

it('超过上限先显示开头，再按需追加，只多一小截时直接显示完', async () => {
  const patch = (count: number) => `@@ -0,0 +1,${count} @@\n${Array.from({ length: count }, (_, index) => `+${index}`).join('\n')}`
  await render(<PatchView key="long" diff={patch(1_500)} path="a.txt" />)
  expect(lines()).toHaveLength(199)
  const more = () => host.querySelector('button')
  expect(more()?.textContent).toBe('再显示 1000 行，还有 1301 行')
  await act(() => more()!.click())
  expect(lines()).toHaveLength(1_199)
  expect(more()?.textContent).toBe('再显示 301 行，还有 301 行')
  await act(() => more()!.click())
  expect(lines()).toHaveLength(1_500)
  expect(more()).toBeNull()

  await render(<PatchView key="short" diff={patch(230)} path="a.txt" />)
  expect(lines()).toHaveLength(230)
  expect(more()).toBeNull()
})

it('含超长行的 hunk 不着色，内容完整显示，其他 hunk 照常着色', async () => {
  vi.mocked(highlightTokens).mockClear()
  const long = 'x'.repeat(30_000)
  await render(<PatchView diff={`@@ -1 +1 @@\n-${long}a\n+${long}b\n@@ -9 +9 @@\n-old\n+fresh`} path="a.html" />)
  expect(vi.mocked(highlightTokens).mock.calls.map(([code]) => code)).toEqual(['old', 'fresh'])
  expect(lines()).toEqual([`-${long}a`, `+${long}b`, '-old', '+fresh'])
})

it('文件改动详情里，Codex 的补丁和标明来自真实文件的补丁显示行号', async () => {
  const show = async (agent: 'codex' | 'pi', authoritativeDiff?: true) => {
    await render(<MessageFileContext.Provider value={{ targetId: 'local', cwd: '/repo', agent }}>
      <FileChangeItem key={`${agent}-${authoritativeDiff}`} item={{ kind: 'fileChange', id: 'f', status: 'completed',
        changes: [{ path: 'a.ts', kind: 'update', diff: '@@ -7 +7 @@\n-a\n+b', authoritativeDiff }] }} />
    </MessageFileContext.Provider>)
    await act(async () => {
      host.querySelector('summary')!.click()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    })
    return numbers().filter(Boolean)
  }
  expect(await show('codex')).toEqual(['7', '7'])
  expect(await show('pi')).toEqual([])
  expect(await show('pi', true)).toEqual(['7', '7'])
})
