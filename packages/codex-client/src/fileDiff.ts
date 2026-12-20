import { getLocale, t } from '../../protocol/src/i18n'

export type DiffSide = 'old' | 'new'
export type DiffRow = {
  text: string
  kind: 'add' | 'remove' | 'context' | 'meta'
  oldLine: number | null
  newLine: number | null
  hunk: number | null
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/** 行号只从 unified diff 的 @@ 头推进。旧、新版本各自保留原行号。 */
export function parseUnifiedDiff(text: string): DiffRow[] {
  const rows: DiffRow[] = []
  visitDiffLines(text, (kind, text, oldLine, newLine, hunk) => rows.push({ kind, text, oldLine, newLine, hunk }))
  return rows
}

// 消息统计和批注使用同一套行分类。只统计时无需为整个补丁分配行对象。
function visitDiffLines(text: string, visit: (
  kind: DiffRow['kind'], line: string, oldLine: number | null, newLine: number | null, hunk: number | null,
) => void): void {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  let hunk: number | null = null
  let oldLine = 0, newLine = 0, oldRemaining = 0, newRemaining = 0

  lines.forEach((line, index) => {
    const header = HUNK.exec(line)
    if (header) {
      hunk = index
      oldLine = Number(header[1])
      oldRemaining = Number(header[2] ?? 1)
      newLine = Number(header[3])
      newRemaining = Number(header[4] ?? 1)
      return visit('meta', line, null, null, null)
    }
    if (line.startsWith('diff ')) hunk = null
    const marker = line[0]
    if (hunk !== null && marker === '+' && newRemaining > 0) {
      newRemaining--
      return visit('add', line, null, newLine++, hunk)
    }
    if (hunk !== null && marker === '-' && oldRemaining > 0) {
      oldRemaining--
      return visit('remove', line, oldLine++, null, hunk)
    }
    // 空的上下文行常被去掉行首的空格，仍占一行。
    if (hunk !== null && (marker === ' ' || line === '') && oldRemaining > 0 && newRemaining > 0) {
      oldRemaining--
      newRemaining--
      return visit('context', line, oldLine++, newLine++, hunk)
    }
    const kind = /^(diff |@@|---|\+\+\+)/.test(line) ? 'meta' : marker === '+' ? 'add' : marker === '-' ? 'remove' : 'context'
    visit(kind, line, null, null, null)
  })
}

export type DiffSelection = { side: DiffSide; anchor: number; focus: number }

export function diffLineNumber(row: DiffRow | undefined, side: DiffSide): number | null {
  return (side === 'old' ? row?.oldLine : row?.newLine) || null
}

export function selectDiffLine(rows: readonly DiffRow[], previous: DiffSelection | null, side: DiffSide, index: number,
  extend: boolean): DiffSelection | null {
  const row = rows[index]
  if (!diffLineNumber(row, side)) return previous
  const anchor = extend && previous?.side === side && rows[previous.anchor]?.hunk === row?.hunk ? previous.anchor : index
  return { side, anchor, focus: index }
}

export function selectedDiffLine(selection: DiffSelection | null, row: DiffRow, side: DiffSide, index: number): boolean {
  return !!selection && selection.side === side && index >= Math.min(selection.anchor, selection.focus) &&
    index <= Math.max(selection.anchor, selection.focus) && !!diffLineNumber(row, side)
}

/** 引用保留对应版本的源码。由工具参数合成的 diff 没有真实源文件行号。 */
export function diffSelectionQuote(path: string, rows: readonly DiffRow[], selection: DiffSelection | null, numbered: boolean): string {
  if (!path || !selection) return ''
  const { side, anchor, focus } = selection
  const start = Math.min(anchor, focus)
  const end = Math.max(anchor, focus)
  const startLine = diffLineNumber(rows[start], side)
  const endLine = diffLineNumber(rows[end], side)
  if (!startLine || !endLine || rows[start]?.hunk !== rows[end]?.hunk) return ''
  const lines = rows.slice(start, end + 1).filter((row) => diffLineNumber(row, side) !== null).map((row) => row.text.slice(1))
  if (lines.length !== endLine - startLine + 1) return ''
  return formatDiffQuote(path, lines.join('\n'), side, numbered ? startLine : null, endLine)
}

/** 划词引用保留原样。跨版本或跨 hunk 的选区无法用一段源码行号表示。side 指并排时划选的那一栏。 */
export function diffTextSelectionQuote(path: string, selected: readonly DiffRow[], text: string, numbered: boolean, only?: DiffSide): string {
  const rows = only ? selected.filter((row) => row.kind !== (only === 'old' ? 'add' : 'remove')) : selected
  if (!path || !text.trim() || !rows.some((row) => row.hunk !== null)) return ''
  const side = only ?? (rows.some((row) => row.kind === 'remove') ? 'old' : 'new')
  const hunk = rows[0]?.hunk
  if (hunk === null || !rows.every((row) => row.hunk === hunk && diffLineNumber(row, side) !== null)) {
    return formatDiffQuote(path, text, null)
  }
  return formatDiffQuote(path, text, side, numbered ? diffLineNumber(rows[0], side) : null, diffLineNumber(rows.at(-1), side))
}

function formatDiffQuote(path: string, text: string, side: DiffSide | null, startLine: number | null = null, endLine: number | null = null): string {
  const version = side === 'old' ? t('差异中的旧版本') : side === 'new' ? t('差异中的新版本') : t('差异片段')
  const range = startLine ? `#L${startLine}${endLine && endLine !== startLine ? `-L${endLine}` : ''}` : ''
  return `${path.replace(/[\r\n]/g, ' ')}${range} (${version})\n${text}`
}

/** 新建和删除的文件可能只带全文、没有增删标记（Codex 就是这样），补成 diff 后才能统计行数和标色。 */
export function wholeFileDiff(kind: string, text: string): string {
  const mark = /^(?:add|create)$/i.test(kind) ? '+' : /^(?:delete|remove)$/i.test(kind) ? '-' : ''
  if (!mark || !text) return text
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  const body = lines.filter((line) => !/^(?:diff |index |new file |deleted file |--- |\+\+\+ )/.test(line))
  if (HUNK.test(body[0] ?? '') || body.every((line) => line.startsWith(mark))) return text
  return [mark === '+' ? `@@ -0,0 +1,${lines.length} @@` : `@@ -1,${lines.length} +0,0 @@`, ...lines.map((line) => mark + line)].join('\n')
}

/** 改动类型的显示名，不认识的类型返回空串。 */
export function changeKindLabel(kind: string | undefined): string {
  const english = getLocale() === 'en'
  switch (kind?.toLowerCase()) {
    case 'add':
    case 'create': return t('新增')
    case 'update':
    case 'modify': return t('修改')
    case 'overwrite': return t('覆盖')
    case 'move': return t('移动')
    // i18n-ignore: 改动类型用过去式，同一原文在按钮上译作 Delete
    case 'delete': case 'remove': return english ? 'Deleted' : '删除'
    // i18n-ignore: 改动类型用过去式，同一原文在按钮上译作 Rename
    case 'rename': return english ? 'Renamed' : '重命名'
    default: return ''
  }
}

/** 统计消息和差异查看器中的 unified diff，文件头不计入。 */
export function countDiffLines(diff: string | undefined | null): { added: number; removed: number } {
  let added = 0
  let removed = 0
  visitDiffLines(diff ?? '', (kind) => {
    if (kind === 'add') added++
    else if (kind === 'remove') removed++
  })
  return { added, removed }
}
