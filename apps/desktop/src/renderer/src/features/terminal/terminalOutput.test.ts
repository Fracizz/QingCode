import { Terminal } from '@xterm/xterm'
import { expect, it, vi } from 'vitest'
import { terminalFileLinks, terminalOscFileLocation, visibleTerminalOutput } from './terminalOutput'

const write = (terminal: Terminal, text: string) => new Promise<void>((resolve) => terminal.write(text, resolve))

it('复制滚动后的可见内容，拼回自动折行并保留换行', async () => {
  const terminal = new Terminal({ cols: 8, rows: 3, allowProposedApi: true })
  try {
    await write(terminal, 'older\r\n\x1b[31m中文ABC\x1b[0m终\r\nnext\r\n\r\nlatest\r\n')
    terminal.scrollToLine(1)
    expect(visibleTerminalOutput(terminal)).toBe('中文ABC终\nnext')
    terminal.scrollToBottom()
    expect(visibleTerminalOutput(terminal)).toBe('\nlatest')
    await write(terminal, '\x1b[?1049h\x1b[Halternate')
    expect(visibleTerminalOutput(terminal)).toBe('alternate')
  } finally {
    terminal.dispose()
  }
})

it('在折行与宽字符后的正确坐标提供项目文件链接', async () => {
  const terminal = new Terminal({ cols: 12, rows: 4, allowProposedApi: true })
  try {
    await write(terminal, '错 src/api.ts:42:7')
    const activate = vi.fn()
    const first = terminalFileLinks(terminal, 1, '/work', activate)
    const second = terminalFileLinks(terminal, 2, '/work', activate)
    expect(first).toHaveLength(1)
    expect(second[0]?.range).toEqual({ start: { x: 4, y: 1 }, end: { x: 6, y: 2 } })
    const event = { ctrlKey: true } as MouseEvent
    second[0]?.activate(event, '')
    expect(activate).toHaveBeenCalledWith(event, { path: '/work/src/api.ts', line: 42, column: 7 })
  } finally {
    terminal.dispose()
  }
})

it('识别 Windows 盘符和单文件名，跳过项目外路径及网址', async () => {
  const terminal = new Terminal({ cols: 96, rows: 4, allowProposedApi: true })
  try {
    await write(terminal, 'C:\\work\\src\\a.ts:12:3 a.ts:4:5 ..\\other\\a.ts:2:1 https://site/a.ts:5:6')
    const activate = vi.fn()
    const links = terminalFileLinks(terminal, 1, 'C:\\Work', activate)
    expect(links.map((link) => link.text)).toEqual(['C:\\work\\src\\a.ts:12:3', 'a.ts:4:5'])
    const event = {} as MouseEvent
    for (const link of links) link.activate(event, link.text)
    expect(activate.mock.calls).toEqual([
      [event, { path: 'C:\\work\\src\\a.ts', line: 12, column: 3 }],
      [event, { path: 'C:\\Work\\a.ts', line: 4, column: 5 }],
    ])
  } finally {
    terminal.dispose()
  }
})

it('OSC 8 超链接里的 file: 目标解析为目标机绝对路径', () => {
  expect(terminalOscFileLocation('file:///C:/Users/me/AppData/Local/Temp/claude/x/images/1.png', 'D:\\code\\work'))
    .toEqual({ path: 'C:/Users/me/AppData/Local/Temp/claude/x/images/1.png' })
  expect(terminalOscFileLocation('file:///tmp/claude/images/a%20b.png', '/home/me/project'))
    .toEqual({ path: '/tmp/claude/images/a b.png' })
  // POSIX 目标：`ls --hyperlink` 会带主机名，路径仍在目标机上。
  expect(terminalOscFileLocation('file://devbox/home/me/a.ts#L3', '/home/me')).toMatchObject({ path: '/home/me/a.ts', line: 3 })
  expect(terminalOscFileLocation('/home/me/a.ts', '/home/me')).toEqual({ path: '/home/me/a.ts' })
})

it('OSC 8 超链接拒绝网址、相对路径、跨风格路径与 Windows UNC 主机', () => {
  expect(terminalOscFileLocation('https://example.com/a.png', '/home/me')).toBeNull()
  expect(terminalOscFileLocation('images/1.png', '/home/me')).toBeNull()
  expect(terminalOscFileLocation('file:///C:/a.png', '/home/me')).toBeNull()
  expect(terminalOscFileLocation('file://server/share/a.png', 'D:\\work')).toBeNull()
  expect(terminalOscFileLocation(`file:///tmp/${'a'.repeat(3000)}`, '/home/me')).toBeNull()
})

it('不带行号的项目内路径确认是文件后才成链接，中文句号不计入路径', async () => {
  const terminal = new Terminal({ cols: 120, rows: 4, allowProposedApi: true })
  try {
    await write(terminal, '方案放在 docs/internal/plan.md。另见 docs/missing.md 和 /etc/hosts')
    const activate = vi.fn()
    // 未提供文件确认时保持旧行为：只识别 路径:行。
    expect(terminalFileLinks(terminal, 1, '/work', activate)).toEqual([])
    const isFile = vi.fn((path: string) => path === '/work/docs/internal/plan.md')
    const links = terminalFileLinks(terminal, 1, '/work', activate, undefined, isFile)
    expect(links.map((link) => link.text)).toEqual(['docs/internal/plan.md'])
    // 没有扩展名的 `/etc/hosts` 不按路径识别，也就不探测。
    expect(isFile.mock.calls.map(([path]) => path)).toEqual(['/work/docs/internal/plan.md', '/work/docs/missing.md'])
    links[0]?.activate({} as MouseEvent, '')
    expect(activate).toHaveBeenCalledWith({}, { path: '/work/docs/internal/plan.md' })
  } finally {
    terminal.dispose()
  }
})

it('项目外的绝对路径（如 Claude 写到临时目录的预览页）确认是文件后成链接，带行号也要确认', async () => {
  const terminal = new Terminal({ cols: 160, rows: 4, allowProposedApi: true })
  try {
    const temp = 'C:\\Users\\me\\AppData\\Local\\Temp\\claude\\scratchpad\\preview.html'
    await write(terminal, `本地副本在 ${temp}。另见 D:\\other\\b.ts:3`)
    const activate = vi.fn()
    expect(terminalFileLinks(terminal, 1, 'D:\\code\\work', activate)).toEqual([])
    const isFile = vi.fn((path: string) => path.endsWith('preview.html'))
    const links = terminalFileLinks(terminal, 1, 'D:\\code\\work', activate, undefined, isFile)
    expect(links.map((link) => link.text)).toEqual([temp])
    expect(isFile.mock.calls.map(([path]) => path)).toEqual([temp, 'D:\\other\\b.ts'])
  } finally {
    terminal.dispose()
  }
})
