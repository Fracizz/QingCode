/** 统计消息和差异查看器中的 unified diff，文件头不计入。 */
export function countDiffLines(diff: string | undefined | null): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of (diff ?? '').split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++
    else if (line.startsWith('-') && !line.startsWith('---')) removed++
  }
  return { added, removed }
}
