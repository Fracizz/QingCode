import { expect, it } from 'vitest'
import { isTaskPanelOpen, matchesTaskCommand, terminalTaskPanel } from './terminalTaskPanel'

const top = '▔'.repeat(60)
const list = (...rows: string[]) => ['● ok', top, '  Background', '  2 shells', '', ...rows, '      Earlier in this session (0)', '', '  x to stop · enter to view · esc to close']
const detail = (status: string, ...command: string[]) => [top, '  Run ping', '  shell', '', `  Status:   ${status}`, '  Runtime:  6s', ...command, '',
  '  Output', '  No output yet', '', '  ← to go back · x to stop · enter/space to close · esc to', '  close']

it('列表取当前选中的运行中任务，其他行和残帧不给出任务', () => {
  const second = "    ● ping -n 902 127.0.0.1 -w 5 | grep -v long…   running"
  const rows = list("  ❯ ● echo ' a b ' && ping -n 903 127.0.0.1        running", second)
  expect(terminalTaskPanel(rows)).toEqual({ kind: 'list', label: "echo ' a b ' && ping -n 903 127.0.0.1" })
  expect(terminalTaskPanel(list('  ❯ ● 检查构建   running · Opus 5.5', second))).toEqual({ kind: 'list', label: '检查构建' })
  expect(terminalTaskPanel(list(second).map((row) => row.replace('      Earlier', '  ❯   Earlier')))).toEqual({ kind: 'list' })
  expect(terminalTaskPanel(list(second))).toBeUndefined()
  expect(terminalTaskPanel(rows.slice(0, -1))).toBeUndefined()
  expect(terminalTaskPanel(null)).toBeUndefined()
  expect(isTaskPanelOpen(rows)).toBe(true)
  expect(isTaskPanelOpen([...rows, '─'.repeat(60), '❯ ', '─'.repeat(60)])).toBe(false)
})

it('详情读出折行和带空行的完整命令，矮屏裁掉底栏时要看到下一栏', () => {
  const rows = detail('running', '  Command:  ping -n 934 127.0.0.1 |', '', '              cat')
  expect(terminalTaskPanel(rows)).toEqual({ kind: 'detail', command: 'ping -n 934 127.0.0.1 |\n\n  cat', running: true })
  expect(terminalTaskPanel(rows.slice(0, -4))).toMatchObject({ kind: 'detail', running: true })
  expect(terminalTaskPanel(rows.slice(0, 8))).toBeUndefined()
  expect(terminalTaskPanel(detail('completed', '  Command:  pnpm test'))).toMatchObject({ running: false })
  expect(terminalTaskPanel(rows.filter((row) => row !== '  shell'))).toBeUndefined()
})

it('比较命令时忽略折行和空白，只有带省略号才按前缀', () => {
  expect(matchesTaskCommand('pnpm\ndev', 'pnpm  dev')).toBe(true)
  expect(matchesTaskCommand('pnpm de…', 'pnpm dev')).toBe(true)
  expect(matchesTaskCommand('pnpm de', 'pnpm dev')).toBe(false)
  expect(matchesTaskCommand('…', 'pnpm dev')).toBe(false)
})
