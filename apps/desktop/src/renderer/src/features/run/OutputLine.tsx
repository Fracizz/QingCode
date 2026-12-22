import { memo, type CSSProperties, type ReactNode } from 'react'
import { findPathsInText, isAbsolutePath, isWebLink, parseFileHref, t, type FileLocation } from '@qn/codex-client'
import { LinkMenu, WebLink } from '../files/LinkMenu'
import { openFile } from '../workspace/openers'
import { styleToCss } from './ansi'
import type { OutputSegment } from './outputModel'

export const outputUrlPattern = /(?<![\w/])https?:\/\/[^\s<>"'`\\，。；！？、（）【】]+/gi

export function outputUrl(candidate: string): string {
  const href = candidate.replace(/[.,;!?]+$/, '')
  // 日志常用括号包住链接，保留网址本身成对的括号。
  return href.replace(/\)+$/, (closing) => {
    const extra = href.split(')').length - href.split('(').length
    return closing.slice(Math.max(0, extra))
  })
}

/** 压缩后的代码等超长行不找文件位置。 */
const MAX_LOCATION_LINE = 4_000
/** 写在路径后面的行号：tsc 和 MSBuild 的 (行,列)，Python 的 ", line 行。 */
const TRAILING_LINE = /^(?:\((\d+)(?:,(\d+))?\)|", line (\d+))/

/** 不带目录的文件名只认 tsc 的 a.ts(行,列): 和 Python 的 File "a.py", line 行，避免把 console.log(1) 当成文件。 */
const BARE_LOCATION = /(?<![^\s"'(])([^\s"'()<>:\\/]+\.[A-Za-z]\w*)(?:\((\d+),(\d+)\)(?=\s?:)|(?<=File "[^"]*)", line (\d+))/g

/** redis.internal:6379 这样的主机和端口，写法与 a.ts:12 相同，只能按常见的域名后缀排除。 */
const HOST_PORT = /^[\w.-]+\.(?:com|net|org|cn|io|local|internal|lan|svc):\d+$/i

/** Windows 路径里的空格和括号会把它切断。片段前面是没写完的盘符路径时接回来；前面已经写到扩展名的是另一个文件。 */
function cutPathLead(before: string, rest: string): string {
  if (/^[A-Za-z]:/.test(rest) || !(/^[\\/]/.test(rest) ? /\)$/ : /\s$/).test(before)) return ''
  const lead = /(?:^|[\s"'(=])([A-Za-z]:[\\/][^:*?"<>|&;]*)$/.exec(before)?.[1] ?? ''
  return /\.\w+\s/.test(lead) ? '' : lead
}

/** 输出里带行号的文件位置。相对路径按命令的工作目录解析。 */
export function outputLocations(text: string, cwd: string): (Required<Pick<FileLocation, 'path' | 'line'>> & { column?: number; start: number; end: number })[] {
  if (text.length > MAX_LOCATION_LINE || !/\d/.test(text)) return []
  const locate = (raw: string, start: number) => {
    const lead = cutPathLead(text.slice(0, start), raw)
    return { path: parseFileHref(lead + raw, cwd, true)?.path, start: start - lead.length }
  }
  const bare = [...text.matchAll(BARE_LOCATION)].flatMap(({ index, 0: whole, 1: name = '', 2: row, 3: column, 4: pythonLine }) => {
    const { path, start } = locate(name, index)
    const line = Number(row ?? pythonLine)
    return path && line > 0 ? [{ path, line, ...(column ? { column: Number(column) } : {}), start, end: index + (row ? whole : name).length }] : []
  })
  return bare.concat(findPathsInText(text, true, { allowBareLocation: true }).flatMap((match) => {
    if (HOST_PORT.test(match.raw)) return []
    const trailing = match.line === undefined ? TRAILING_LINE.exec(text.slice(match.end, match.end + 32)) : null
    const line = match.line ?? Number(trailing?.[1] ?? trailing?.[3])
    const column = match.column ?? (trailing?.[2] ? Number(trailing[2]) : undefined)
    const { path, start } = locate(match.raw, match.start)
    if (!(line > 0) || !path || !isAbsolutePath(path)) return []
    return [{ path, line, ...(column ? { column } : {}), start, end: match.end + (trailing?.[1] ? trailing[0].length : 0) }]
  }))
}

/** 一行输出。网址总是可点，files 为真时带行号的文件位置也可点。 */
export const OutputLine = memo(function OutputLine({ segments, targetId, cwd, files = false }: {
  segments: OutputSegment[]
  targetId: string
  cwd: string
  files?: boolean
}) {
  // ANSI 切色可能发生在链接中间。按整行找链接，再按同一偏移取带样式的文字。
  const text = segments.map((segment) => segment.text).join('')
  let segmentIndex = 0
  let segmentOffset = 0
  let offset = 0
  const takeUntil = (end: number): ReactNode[] => {
    const parts: ReactNode[] = []
    while (offset < end) {
      const segment = segments[segmentIndex]!
      const length = Math.min(end - offset, segment.text.length - segmentOffset)
      parts.push(
        <span
          key={offset}
          style={styleToCss(segment.style) as CSSProperties}
          className={segment.err && !segment.style.fg ? 'text-qn-danger/90' : undefined}
        >
          {segment.text.slice(segmentOffset, segmentOffset + length)}
        </span>,
      )
      offset += length
      segmentOffset += length
      if (segmentOffset === segment.text.length) {
        segmentIndex++
        segmentOffset = 0
      }
    }
    return parts
  }

  const links: { start: number; end: number; render: (label: ReactNode) => ReactNode }[] = []
  for (const match of text.matchAll(outputUrlPattern)) {
    const href = outputUrl(match[0])
    if (!isWebLink(href)) continue
    links.push({
      start: match.index, end: match.index + href.length,
      render: (label) => <WebLink key={match.index} href={href} previewContext={{ targetId, cwd }} className="text-qn-accent underline underline-offset-2">{label}</WebLink>,
    })
  }
  if (files) for (const { start, end, path, line, column } of outputLocations(text, cwd)) {
    if (links.some((link) => start < link.end && end > link.start)) continue
    const open = () => openFile({ targetId, path, line, ...(column ? { column } : {}) })
    links.push({
      start, end,
      render: (label) => <LinkMenu key={start} link={{ kind: 'file', targetId, path, open, reference: `${path}:${line}${column ? `:${column}` : ''}` }}>
        <button type="button" data-qn-tip={t('打开文件 {path}', { path: `${path}:${line}` })} onClick={open}
          className="rounded-sm text-qn-accent underline decoration-dotted underline-offset-2 hover:bg-qn-accent/10">{label}</button>
      </LinkMenu>,
    })
  }
  const parts: ReactNode[] = []
  for (const { start, end, render } of links.sort((a, b) => a.start - b.start)) {
    parts.push(takeUntil(start))
    parts.push(render(takeUntil(end)))
  }
  parts.push(takeUntil(text.length))
  return <>{parts}</>
})
