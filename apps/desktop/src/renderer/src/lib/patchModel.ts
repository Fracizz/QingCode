import { parseUnifiedDiff, type DiffRow } from '@qn/codex-client'

/** index 是这一行在完整解析结果里的位置，批注按它取回原始行。 */
export type PatchRow = DiffRow & { index: number }
/** 并排显示的一行。meta 有值时是跨两栏的说明行。 */
export type PatchPair = { left: PatchRow | null; right: PatchRow | null; meta?: PatchRow }
/** 行内与配对行不同的字符区间，从去掉行首标记后的第一个字符算起。 */
export type ChangedRange = readonly [start: number, end: number]

const FILE_HEADER = /^(?:diff --git |index [0-9a-f]|--- |\+\+\+ )/

/** 文件名由外层标题显示，补丁里的文件头不再占行。其余说明（新建、重命名、末尾无换行）保留。 */
export function patchRows(diff: string): PatchRow[] {
  const rows = parseUnifiedDiff(diff).map((row, index) => ({ ...row, index }))
  const hasHunks = rows.some((row) => row.hunk !== null)
  return rows.flatMap((row) => {
    if (row.hunk !== null) return [row]
    if (FILE_HEADER.test(row.text)) return []
    if (!hasHunks || row.kind !== 'context') return [row]
    return row.text.trim() ? [{ ...row, kind: 'meta' as const }] : []
  })
}

export function isHunkHeader(row: DiffRow): boolean {
  return row.kind === 'meta' && row.text.startsWith('@@')
}

/** 去掉行首标记后的源码。 */
export function patchText(row: DiffRow): string {
  return row.kind === 'add' || row.kind === 'remove' || (row.kind === 'context' && row.hunk !== null) ? row.text.slice(1) : row.text
}

/** 连续的删除行和随后的新增行按先后一一配对，用于并排显示和行内标记。 */
export function patchPairs(rows: readonly PatchRow[]): PatchPair[] {
  const pairs: PatchPair[] = []
  for (let index = 0; index < rows.length;) {
    const row = rows[index]!
    if (row.kind === 'meta' || row.kind === 'context') {
      pairs.push(row.kind === 'meta' ? { left: null, right: null, meta: row } : { left: row, right: row })
      index++
      continue
    }
    const removed: PatchRow[] = []
    const added: PatchRow[] = []
    while (rows[index]?.kind === 'remove') removed.push(rows[index++]!)
    while (rows[index]?.kind === 'add') added.push(rows[index++]!)
    for (let line = 0; line < Math.max(removed.length, added.length); line++) {
      pairs.push({ left: removed[line] ?? null, right: added[line] ?? null })
    }
  }
  return pairs
}

const WORD = /[\p{L}\p{N}_$]/u
const LOW_SURROGATE = /[\uDC00-\uDFFF]/

/** 配对的两行之间真正变化的部分。差别太大时返回 null，整行都标出来反而看不到重点。 */
export function changedRanges(before: string, after: string): { before: ChangedRange; after: ChangedRange } | null {
  const limit = Math.min(before.length, after.length)
  let start = 0
  while (start < limit && before[start] === after[start]) start++
  let end = 0
  while (end < limit - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++
  // 退到词的边界，不把标识符或一个字符的两半拆开。
  const inWord = (at: number) => [before[at], after[at]].some((char) => WORD.test(char ?? ''))
  while (start > 0 && ((WORD.test(before[start - 1]!) && inWord(start)) || LOW_SURROGATE.test(before[start] ?? after[start] ?? ''))) start--
  const tail = (text: string) => text[text.length - end - 1] ?? ''
  while (end > 0 && ((WORD.test(before[before.length - end]!) && (WORD.test(tail(before)) || WORD.test(tail(after))))
    || LOW_SURROGATE.test(before[before.length - end]!))) end--
  const shared = before.slice(0, start).trim().length + before.slice(before.length - end).trim().length
  if (shared * 3 < Math.max(before.trim().length, after.trim().length)) return null
  return { before: [start, before.length - end], after: [start, after.length - end] }
}

/** 每个改动行要标出的区间，键为行的 index。 */
export function patchMarks(rows: readonly PatchRow[]): Map<number, ChangedRange> {
  const marks = new Map<number, ChangedRange>()
  for (const { left, right } of patchPairs(rows)) {
    if (!left || !right || left === right) continue
    const ranges = changedRanges(patchText(left), patchText(right))
    if (!ranges) continue
    if (ranges.before[0] < ranges.before[1]) marks.set(left.index, ranges.before)
    if (ranges.after[0] < ranges.after[1]) marks.set(right.index, ranges.after)
  }
  return marks
}

export type PatchChunk = { rows: PatchRow[]; code: string }

/**
 * 着色单位。每个 hunk 的旧、新两侧各是一段连续源码，混在一起会让语法状态错乱；
 * 上下文行两侧相同，只取新的一侧。
 */
export function patchChunks(rows: readonly PatchRow[]): PatchChunk[] {
  const hunks = new Map<number | null, PatchRow[]>()
  for (const row of rows) {
    if (row.kind === 'meta') continue
    const hunk = hunks.get(row.hunk)
    if (hunk) hunk.push(row)
    else hunks.set(row.hunk, [row])
  }
  const chunks: PatchChunk[] = []
  for (const hunk of hunks.values()) {
    const sides = [hunk.filter(({ kind }) => kind !== 'remove')]
    if (hunk.some(({ kind }) => kind === 'remove')) sides.unshift(hunk.filter(({ kind }) => kind !== 'add'))
    for (const side of sides) if (side.length) chunks.push({ rows: side, code: side.map(patchText).join('\n') })
  }
  return chunks
}

export type TextPiece = { text: string; token?: number; changed: boolean }

/** 把一行按着色片段和变化区间切开。着色结果与原文对不上时只按变化区间切。 */
export function patchPieces(text: string, tokens: readonly string[] | undefined, mark: ChangedRange | undefined): TextPiece[] {
  const pieces: TextPiece[] = []
  const add = (from: number, to: number, token?: number) => {
    const cuts = [from, ...(mark ?? []).filter((at) => at > from && at < to), to]
    for (let index = 1; index < cuts.length; index++) {
      const start = cuts[index - 1]!
      const end = cuts[index]!
      if (start < end) pieces.push({ text: text.slice(start, end), ...(token === undefined ? {} : { token }), changed: !!mark && start >= mark[0] && end <= mark[1] })
    }
  }
  if (!tokens || tokens.join('') !== text) add(0, text.length)
  else {
    let offset = 0
    tokens.forEach((token, index) => {
      add(offset, offset + token.length, index)
      offset += token.length
    })
  }
  return pieces
}
