import { countDiffLines } from '@qn/codex-client'

export { parseUnifiedDiff, type DiffRow } from '@qn/codex-client'

export function diffStat(text: string): { add: number; remove: number } {
  const { added: add, removed: remove } = countDiffLines(text)
  return { add, remove }
}

const PATCH_HUNK = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/

export type PatchResult = { text: string; applied: boolean }

/**
 * 把统一 diff 应用到旧版本，得到新版本文本（staged / commit 差异的右侧内容）。
 * 上下文与删除行从原文取，新增行从 diff 取；原文与 hunk 行号对不上时标记 applied:false。
 */
export function applyUnifiedDiff(original: string, diff: string): PatchResult {
  const source = original.replace(/\r\n/g, '\n')
  const lines = source.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  if (!diff.trim()) return { text: source, applied: true }

  const out: string[] = []
  let cursor = 0
  let oldRemaining = 0
  let newRemaining = 0
  let applied = true
  let lastWasOutput = false

  const copyUntil = (end: number) => {
    if (end < cursor || end > lines.length) applied = false
    while (cursor < end && cursor < lines.length) {
      const final = cursor === lines.length - 1 && !source.endsWith('\n')
      out.push(lines[cursor++]! + (final ? '' : '\n'))
    }
  }
  for (const line of diff.replace(/\r\n/g, '\n').split('\n')) {
    const header = PATCH_HUNK.exec(line)
    if (header) {
      if (oldRemaining || newRemaining) applied = false
      oldRemaining = Number(header[2] ?? 1)
      newRemaining = Number(header[3] ?? 1)
      // 纯插入的旧区间长度为零，起点指向插入位置的前一行。
      copyUntil(Number(header[1]) - (oldRemaining ? 1 : 0))
      lastWasOutput = false
      continue
    }
    if (line.startsWith('\\ ')) {
      // 无换行标记也可能跟在删除行后，只修正实际写入新版本的行。
      if (lastWasOutput) out[out.length - 1] = out.at(-1)!.slice(0, -1)
      lastWasOutput = false
      continue
    }
    lastWasOutput = false
    if (!oldRemaining && !newRemaining) continue
    const marker = line[0]
    const consumes = marker === ' ' || marker === '-'
    const emits = marker === ' ' || marker === '+'
    if ((!consumes && !emits) || (consumes && !oldRemaining) || (emits && !newRemaining)) {
      applied = false
      continue
    }
    const text = line.slice(1)
    if (consumes) {
      if (lines[cursor] !== text) applied = false
      oldRemaining--
    }
    if (emits) {
      out.push((marker === ' ' ? lines[cursor] ?? '' : text) + '\n')
      newRemaining--
      lastWasOutput = true
    }
    if (consumes) cursor++
  }
  copyUntil(lines.length)
  return { text: out.join(''), applied: applied && !oldRemaining && !newRemaining }
}
