// 只依赖两端 xterm 的公开读屏接口，不能从纯文本猜测用户是否输入了草稿。
type ChatBuffer = {
  baseY: number
  cursorX: number
  cursorY: number
  getLine(row: number): {
    length: number
    translateToString(trim: boolean): string
    getCell(column: number): {
      getChars(): string
      isDim(): number
      isInverse(): number
    } | undefined
  } | undefined
}

/** suggestion：从提示符中移除的 CLI 灰显建议，聊天输入框可像主聊一样展示。 */
export type TerminalScreenLines = string[] & { suggestion?: string }

/** 只在当前单行提示符内排除灰显建议。保留历史、菜单、正常文字和任何混合输入。 */
export function terminalChatScreen(buffer: ChatBuffer, rows: number): TerminalScreenLines {
  const lines = Array.from({ length: rows }, (_, row) =>
    buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? '')
  const bottom = lines.findLastIndex((line) => /^\s*─{8}/u.test(line))
  const row = bottom - 1
  const text = lines[row]
  const prefix = text?.match(/^ *❯[ \u00a0](?=\S)/u)?.[0]
  if (!text || !prefix || !/^\s*─{8}/u.test(lines[row - 1] ?? '')) return lines
  const line = buffer.getLine(buffer.baseY + row)
  if (!line) return lines
  // CLI 可用反色首字绘制光标。其余可见字符须全部带弱化属性，不按颜色或文案判断。
  const start = prefix.length
  const inverse = line.getCell(start)?.isInverse()
  if (!inverse && (buffer.cursorY !== row || buffer.cursorX !== start)) return lines
  let dim = false
  for (let x = start; x < line.length; x++) {
    const cell = line.getCell(x)
    if (!cell) return lines
    if (!cell.getChars().trim()) continue
    if (cell.isDim()) dim = true
    else if (x !== start || !inverse) return lines
  }
  if (!dim) return lines
  lines[row] = prefix
  const suggestion = text.slice(start).trim()
  return suggestion ? Object.assign(lines, { suggestion }) : lines
}
