// LCS 表的格数上限。超过时整段删除再新增，避免大段改写占住 daemon 的事件循环。
const MAX_LCS_CELLS = 250_000

/**
 * 由工具参数生成统一 diff 文本。参数里只有 old/new 片段，没有它在文件中的位置，
 * 所以始终只有一个从第 1 行算起的 hunk，行号不代表真实位置。
 */
export function unifiedDiff(path: string, before: string, after: string): string {
  const oldLines = before ? before.split('\n') : []
  const newLines = after ? after.split('\n') : []
  // 两侧都以换行结尾，或其中一侧为空时，split 多出的空串不是真实的行。
  const complete = (text: string) => !text || text.endsWith('\n')
  if (complete(before) && complete(after)) {
    oldLines.pop()
    newLines.pop()
  }
  return [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
    ...diffLines(oldLines, newLines),
  ].join('\n')
}

/** 按原文逐行比较，不归一化换行符：只改了行尾时也是真实改动。 */
function diffLines(before: string[], after: string[]): string[] {
  const shorter = Math.min(before.length, after.length)
  let head = 0
  while (head < shorter && before[head] === after[head]) head++
  let tail = 0
  while (tail < shorter - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++
  const context = (line: string) => ` ${line}`
  return [
    ...before.slice(0, head).map(context),
    ...changedLines(before.slice(head, before.length - tail), after.slice(head, after.length - tail)),
    ...before.slice(before.length - tail).map(context),
  ]
}

function changedLines(before: string[], after: string[]): string[] {
  const rows = before.length
  const width = after.length + 1
  const replaced = [...before.map((line) => `-${line}`), ...after.map((line) => `+${line}`)]
  if (!rows || !after.length || rows * after.length > MAX_LCS_CELLS) return replaced
  // common[i * width + j] 是 before[i..] 与 after[j..] 的最长公共子序列长度；受格数上限约束，不会超过 500。
  const common = new Uint16Array((rows + 1) * width)
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      common[i * width + j] = before[i] === after[j]
        ? common[(i + 1) * width + j + 1]! + 1
        : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!)
    }
  }
  const out: string[] = []
  // 同一处改动先列删除再列新增，不让两者交错。
  let added: string[] = []
  let i = 0
  let j = 0
  while (i < rows || j < after.length) {
    if (i < rows && j < after.length && before[i] === after[j]) {
      out.push(...added, ` ${before[i]}`)
      added = []
      i++
      j++
    } else if (j >= after.length || (i < rows && common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) {
      out.push(`-${before[i++]}`)
    } else {
      added.push(`+${after[j++]}`)
    }
  }
  return [...out, ...added]
}
