/** Claude 编辑工具的结构化结果 → 文件改动。SDK 实时消息与 CLI 会话记录的字段相同，两处共用。 */
import { asRecord } from '../agentV2'

/** 单个文件的 diff 字符上限，超出时不展示补丁。 */
export const DIFF_CHARS = 32_768

export interface ToolResultChange {
  path: string
  kind: 'add' | 'update'
  diff?: string
  authoritativeDiff?: true
}

export function structuredDiff(hunks: unknown, filePath: string): string | undefined {
  if (!Array.isArray(hunks) || !hunks.length || hunks.length > 40) return
  const diff = [`--- a/${filePath}`, `+++ b/${filePath}`]
  let length = diff.join('\n').length
  for (const value of hunks) {
    const hunk = asRecord(value)
    if (!hunk) return
    const { oldStart, oldLines, newStart, newLines, lines } = hunk
    if (![oldStart, oldLines, newStart, newLines].every((n) =>
      typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) || !Array.isArray(lines)) return
    const header = `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`
    diff.push(header)
    length += header.length + 1
    for (const value of lines) {
      if (typeof value !== 'string') return
      const line = value.replace(/\r$/, '')
      if (!/^[ +\-\\]/.test(line) || /[\r\n]/.test(line)) return
      length += line.length + 1
      if (length > DIFF_CHARS) return
      diff.push(line)
    }
  }
  if (length <= DIFF_CHARS) return diff.join('\n')
}

/** Edit 的结果没有 type，只能凭补丁确认；两者都没有时不是文件改动。 */
export function toolResultChange(value: unknown): ToolResultChange | undefined {
  const details = asRecord(value)
  const file = details?.filePath
  if (!details || typeof file !== 'string' || !file || file.length > 4096) return
  const kind = details.type
  const diff = structuredDiff(details.structuredPatch, file)
  if (!diff && kind !== 'create' && kind !== 'update') return
  return { path: file, kind: kind === 'create' ? 'add' : 'update', ...(diff ? { diff, authoritativeDiff: true } : {}) }
}
