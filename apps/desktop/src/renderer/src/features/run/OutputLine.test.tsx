// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CommandOutput } from '../../components/CommandOutput'
import { CommandDetails } from '../../components/MessageToolDetails'
import { TooltipProvider } from '../../components/primitives'
import { subscribeOpen } from '../workspace/openers'
import { outputLocations } from './OutputLine'

let host: HTMLDivElement
let root: Root
const render = (node: ReactNode) => act(() => root.render(<TooltipProvider>{node}</TooltipProvider>))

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

it.each([
  ['src/a.ts:12:5 - error', 'src/a.ts:12:5', { path: '/repo/src/a.ts', line: 12, column: 5 }],
  ['src/a.ts(12,5): error TS1', 'src/a.ts(12,5)', { path: '/repo/src/a.ts', line: 12, column: 5 }],
  ['a.config.ts(12,5): error TS1', 'a.config.ts(12,5)', { path: '/repo/a.config.ts', line: 12, column: 5 }],
  ['  File "/lib/x.py", line 12, in run', '/lib/x.py', { path: '/lib/x.py', line: 12 }],
  ['  File "x.py", line 12', 'x.py', { path: '/repo/x.py', line: 12 }],
  ['at run (../b.js:3)', '../b.js:3', { path: '/b.js', line: 3 }],
  ['a.ts:7: TODO', 'a.ts:7', { path: '/repo/a.ts', line: 7 }],
  ['C:\\Program Files (x86)\\sdk\\a.targets(3,4): error MSB1', 'C:\\Program Files (x86)\\sdk\\a.targets(3,4)', { path: 'C:\\Program Files (x86)\\sdk\\a.targets', line: 3, column: 4 }],
  ['  at run (D:/my app/b.js:3:1)', 'D:/my app/b.js:3:1', { path: 'D:/my app/b.js', line: 3, column: 1 }],
  ['D:\\app\\my file.cs(3,4): error CS1', 'D:\\app\\my file.cs(3,4)', { path: 'D:\\app\\my file.cs', line: 3, column: 4 }],
  ['D:\\app one /lib/b.ts:3', '/lib/b.ts:3', { path: '/lib/b.ts', line: 3 }],
  ['D:\\app\\a.txt -> src/b.ts:3', 'src/b.ts:3', { path: '/repo/src/b.ts', line: 3 }],
])('识别输出里的文件位置：%s', (text, label, location) => {
  const found = outputLocations(text, '/repo')
  expect(found).toHaveLength(1)
  const { start, end, ...rest } = found[0]!
  expect(text.slice(start, end)).toBe(label)
  expect(rest).toEqual(location)
})

it('没有行号、不像文件或无法确定目录的片段不加链接', () => {
  for (const text of ['写入 src/a.ts', '12:30:45 done', 'localhost:3000', 'redis.internal:6379', 'console.log(1,2)', 'v1.2.3', 'src/a.ts:0']) {
    expect(outputLocations(text, '/repo')).toEqual([])
  }
  expect(outputLocations('src/a.ts:12', '')).toEqual([])
  expect(outputLocations('C:\\repo\\a.cs(3,4): error', '')).toMatchObject([{ path: 'C:\\repo\\a.cs', line: 3, column: 4 }])
})

it('命令输出还原颜色，网址和跨颜色的文件位置可点，文字与去掉控制符的原文一致', async () => {
  const open = vi.fn()
  const unsubscribe = subscribeOpen(open)
  const plain = 'FAIL src/a.ts:12:5\n\nsee http://localhost:3000/b.ts:8\nfile:///tmp/x 完成'
  const colored = plain.replace('FAIL', '\u001b[31mFAIL\u001b[0m').replace('a.ts', '\u001b[1ma.ts\u001b[0m').replace('\n\n', '\r\n\r\n')
  await render(<CommandOutput targetId="ssh" cwd="/repo" text={`${colored}\n`} />)
  expect(host.querySelector('pre')?.textContent).toBe(plain)
  expect([...host.querySelectorAll('span')].find((span) => span.textContent === 'FAIL')?.style.color).not.toBe('')
  expect(Array.from(host.querySelectorAll('a'), (link) => link.textContent)).toEqual(['http://localhost:3000/b.ts:8'])
  const files = [...host.querySelectorAll('button')]
  expect(files.map((button) => button.textContent)).toEqual(['src/a.ts:12:5'])
  await act(() => files[0]!.click())
  unsubscribe()
  expect(open).toHaveBeenCalledExactlyOnceWith({ kind: 'file', targetId: 'ssh', path: '/repo/src/a.ts', line: 12, column: 5 })
})

it('长输出只显示末尾 200 行，只有空行时提示无输出', async () => {
  const text = Array.from({ length: 250 }, (_, index) => `第 ${index} 行`)
  await render(<CommandOutput targetId="local" cwd="/repo" text={`${text.join('\n')}\n`} />)
  expect(host.querySelector('pre')?.textContent).toBe(`…（仅显示末尾 200 行）${text.slice(50).join('\n')}`)
  await render(<CommandOutput targetId="local" cwd="/repo" text={`${text.slice(50).join('\n')}\n`} />)
  expect(host.querySelector('pre')?.textContent).toBe(text.slice(50).join('\n'))

  await render(<CommandDetails running={false} item={{ kind: 'command', id: 'c', command: 'true', output: '\n', status: 'completed' }} />)
  expect(host.querySelector('pre')).toBeNull()
  expect(host.textContent).toContain('无输出')
})
