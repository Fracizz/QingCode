import { Chunk } from '@codemirror/merge'
import { Text } from '@codemirror/state'

/**
 * 当前文档相对 HEAD 的一处改动，行号从 1 开始。
 * 删除处没有对应的行：line 是删除点之后的那一行，删在文末时 after 为 true，表示在 line 之后。
 */
export type LineChange =
  | { kind: 'added' | 'modified'; from: number; to: number }
  | { kind: 'deleted'; line: number; after: boolean; count: number }

/** 超过这个长度不再计算，避免大文件编辑时卡顿。 */
export const MAX_DIFF_LENGTH = 1_000_000
/** 与差异视图相同的精度，另加耗时上限，超时后退回较粗的结果。 */
const DIFF_CONFIG = { scanLimit: 500, timeout: 200 }
const PADDING = Text.of(['-', ''])

export function lineChanges(original: Text, current: Text): LineChange[] {
  if (original.length > MAX_DIFF_LENGTH || current.length > MAX_DIFF_LENGTH || original.eq(current)) return []
  // 两边首行都是空行时，Chunk 会把文件开头的改动算到下一行，漏掉一行。垫一行相同内容再计算。
  if (original.length > 0 && current.length > 0 && !original.line(1).length && !current.line(1).length) {
    return lineChanges(PADDING.append(original), PADDING.append(current)).map((change) => change.kind === 'deleted'
      ? { ...change, line: change.line - 1 } : { ...change, from: change.from - 1, to: change.to - 1 })
  }
  return Chunk.build(original, current, DIFF_CONFIG).flatMap((chunk): LineChange[] => {
    let oldFrom = original.lineAt(chunk.fromA).number
    let newFrom = current.lineAt(chunk.fromB).number
    // 空文档也有一个空行，它不是文件里的内容。
    let oldCount = chunk.toA === chunk.fromA || original.length === 0 ? 0 : original.lineAt(chunk.endA).number - oldFrom + 1
    let newCount = chunk.toB === chunk.fromB || current.length === 0 ? 0 : current.lineAt(chunk.endB).number - newFrom + 1
    // 差异块可能带上首尾未变的行，例如在没有换行结尾的文件末尾追加内容，去掉后才能区分新增与修改。
    while (oldCount > 0 && newCount > 0 && original.line(oldFrom).text === current.line(newFrom).text) {
      oldFrom++
      newFrom++
      oldCount--
      newCount--
    }
    while (oldCount > 0 && newCount > 0 &&
      original.line(oldFrom + oldCount - 1).text === current.line(newFrom + newCount - 1).text) {
      oldCount--
      newCount--
    }
    if (newCount > 0) return [{ kind: oldCount > 0 ? 'modified' : 'added', from: newFrom, to: newFrom + newCount - 1 }]
    if (oldCount === 0) return []
    const after = newFrom > current.lines
    return [{ kind: 'deleted', line: after ? current.lines : newFrom, after, count: oldCount }]
  })
}
