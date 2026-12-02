/** 由工具参数生成统一 diff 文本；只有 old/new 字符串，无法给出真实行号。 */
export function unifiedDiff(path: string, before: string, after: string): string {
  const oldLines = before ? before.split('\n') : []
  const newLines = after ? after.split('\n') : []
  return [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
  ].join('\n')
}
