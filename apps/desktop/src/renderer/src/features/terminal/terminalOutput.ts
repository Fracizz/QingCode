import { findPathsInText, isAbsolutePath, parseFileHref, pathStyle, projectPathKey } from '@qn/codex-client'
import type { FileLocation } from '@qn/codex-client'
import type { IBufferLine, ILink, Terminal } from '@xterm/xterm'

// 超长的压缩文本等不参与链接识别，避免鼠标移动时扫描大量回滚内容。
const MAX_LINK_CELLS = 8192

function endColumn(line: IBufferLine, next: IBufferLine | undefined, cols: number): number {
  const end = Math.min(line.length, cols)
  // 宽字符提前折行时，xterm 会在前一行末尾留一个空单元格。保留用户实际写入的空格。
  if (end && next?.isWrapped && next.getCell(0)?.getWidth() === 2 && line.getCell(end - 1)?.getChars() === '') {
    return end - 1
  }
  return end
}

export function visibleTerminalOutput(terminal: Pick<Terminal, 'buffer' | 'cols' | 'rows'>): string {
  const buffer = terminal.buffer.active
  const start = buffer.viewportY
  const end = Math.min(start + terminal.rows, buffer.length)
  const lines: string[] = []
  for (let row = start; row < end; row += 1) {
    const line = buffer.getLine(row)
    if (!line) continue
    const next = row + 1 < end ? buffer.getLine(row + 1) : undefined
    const text = line.translateToString(!next?.isWrapped, 0, endColumn(line, next, terminal.cols))
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text
    else lines.push(text)
  }
  while (lines.at(-1) === '') lines.pop()
  return lines.join('\n')
}

/** 整个当前缓冲区（含回滚）的纯文本：合并自动折行、去掉行尾空白，xterm 已不含 ANSI 转义。 */
export function terminalBufferText(terminal: Pick<Terminal, 'buffer' | 'cols'>): string {
  const buffer = terminal.buffer.active
  const lines: string[] = []
  for (let row = 0; row < buffer.length; row += 1) {
    const line = buffer.getLine(row)
    if (!line) continue
    const next = row + 1 < buffer.length ? buffer.getLine(row + 1) : undefined
    const text = line.translateToString(!next?.isWrapped, 0, endColumn(line, next, terminal.cols))
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text
    else lines.push(text)
  }
  while (lines.at(-1)?.trim() === '') lines.pop()
  return lines.map((line) => line.trimEnd()).join('\n')
}

export function terminalFileLinks(
  terminal: Pick<Terminal, 'buffer' | 'cols'>,
  bufferLineNumber: number,
  cwd: string,
  activate: (event: MouseEvent, location: FileLocation) => void,
  hover?: (event: MouseEvent, location: FileLocation | null) => void,
  /**
   * 不带行号的路径（如 Agent 回复里的 `docs/plan.md`）和项目外的路径只有确认是现有文件才成链接，避免把普通文字当路径。
   * 返回 true 表示已确认是文件；缺省时只识别项目内的 `路径:行[:列]`。
   */
  isFile?: (path: string) => boolean,
): ILink[] {
  const { cols } = terminal
  const buffer = terminal.buffer.active
  const hoveredRow = bufferLineNumber - 1
  let first = hoveredRow
  let last = hoveredRow
  while (first > 0 && buffer.getLine(first)?.isWrapped) {
    first -= 1
    if ((last - first + 1) * cols > MAX_LINK_CELLS) return []
  }
  while (buffer.getLine(last + 1)?.isWrapped) {
    last += 1
    if ((last - first + 1) * cols > MAX_LINK_CELLS) return []
  }

  const cell = buffer.getNullCell()
  const cells: { x: number; y: number; width: number }[] = []
  let text = ''
  for (let row = first; row <= last; row += 1) {
    const line = buffer.getLine(row)
    if (!line) return []
    const end = endColumn(line, row < last ? buffer.getLine(row + 1) : undefined, cols)
    for (let col = 0; col < end; col += 1) {
      if (!line.getCell(col, cell)) continue
      const width = cell.getWidth()
      if (!width) continue
      const chars = cell.getChars() || ' '
      if (text.length + chars.length > MAX_LINK_CELLS) return []
      const position = { x: col + 1, y: row + 1, width }
      for (let i = 0; i < chars.length; i += 1) cells.push(position)
      text += chars
    }
  }

  const root = projectPathKey(cwd)
  const prefix = root.endsWith('/') ? root : `${root}/`
  const style = pathStyle(cwd)
  const links: ILink[] = []
  for (const match of findPathsInText(text, true, { allowBareLocation: true })) {
    if (match.raw.includes('#')) continue
    const bare = match.line === undefined && match.column === undefined
    if (bare ? !isFile : !Number.isSafeInteger(match.line) || !/:[1-9][0-9]*(?::[1-9][0-9]*)?$/.test(match.raw)) continue
    if (match.column !== undefined && !Number.isSafeInteger(match.column)) continue
    if (style === 'posix' && match.path.includes('\\')) continue
    const location = parseFileHref(match.raw, cwd, true)
    if (!location || !isAbsolutePath(location.path) || pathStyle(location.path) !== style) continue
    const key = projectPathKey(location.path)
    if (key === root) continue
    // 项目外的路径（如 Claude 写到临时目录的预览页）同样可点，但一律先确认是现有文件，带行号也不例外。
    const outside = !key.startsWith(prefix)
    if ((bare || outside) && !isFile?.(location.path)) continue
    const start = cells[match.start]
    const end = cells[match.end - 1]
    if (!start || !end || start.y > bufferLineNumber || end.y < bufferLineNumber) continue
    links.push({
      text: match.raw,
      range: { start: { x: start.x, y: start.y }, end: { x: end.x + end.width - 1, y: end.y } },
      activate: (event) => activate(event, location),
      ...(hover ? { hover: (event: MouseEvent) => hover(event, location), leave: (event: MouseEvent) => hover(event, null) } : {}),
    })
  }
  return links
}

const MAX_OSC_LINK_LENGTH = 2048

/**
 * 解析 OSC 8 超链接里的文件目标（如 Claude Code 的 `[Image #1]` 指向 file:///C:/…/images/1.png）。
 * 超链接已写明完整目标，所以不像正文识别那样限定在项目目录内；只接受 file: 与绝对路径。
 * 路径按终端 cwd 的风格判断，路径都在目标机上，因此 POSIX 目标忽略 `ls --hyperlink` 带的主机名；
 * Windows 目标不接受带主机名的 UNC 链接。
 */
export function terminalOscFileLocation(uri: string, cwd: string): FileLocation | null {
  if (!uri || uri.length > MAX_OSC_LINK_LENGTH) return null
  const style = pathStyle(cwd)
  let href = uri
  if (/^file:/i.test(uri)) {
    let url: URL
    try {
      url = new URL(uri)
    } catch {
      return null
    }
    if (url.hostname && url.hostname.toLowerCase() !== 'localhost') {
      if (style === 'windows') return null
      url.hostname = ''
      href = url.href
    }
  } else if (!isAbsolutePath(uri)) {
    return null
  }
  const location = parseFileHref(href, cwd)
  if (!location || !isAbsolutePath(location.path) || pathStyle(location.path) !== style) return null
  return location
}
