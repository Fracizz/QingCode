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

/**
 * 聊天盖住终端时至少保留的行数。手机弹出键盘或面板很矮时，CLI 在 7 行以内画不出输入框下边框，聊天就读不到输入框。
 * 提问面板比屏幕高时 CLI 会裁掉标题，聊天认不出选项，卡片会随键盘弹出和收起反复消失。四个选项各带数行说明约需 30 行。
 * 隐藏的终端不必完整显示，多出的行不影响界面，回到终端时再按实际高度适配。
 */
export const TERMINAL_CHAT_MIN_ROWS = 40

/** suggestion：从提示符中移除的 CLI 灰显建议，聊天输入框可像主聊一样展示。 */
export type TerminalScreenLines = string[] & { suggestion?: string }

/**
 * 输入框上边框所在行，找不到返回 -1。命名会话（如分支）的名称画在上边框右侧，窄屏时横线可能只剩末尾一格，
 * 此时须紧接提示符才算边框，不把正文里的横线当成输入框。
 */
export function terminalPromptTop(lines: readonly string[], bottom: number): number {
  return lines.findLastIndex((line, index) => index < bottom && (/^\s*─{8}/u.test(line) ||
    (/^\s*─{0,7}\s*\S.*\s─+\s*$/u.test(line) && /^\s*❯(?:\s|$)/u.test(lines[index + 1] ?? ''))))
}

/** 只在当前提示符内排除灰显建议，窄屏折成多行时同样识别。保留历史、菜单、正常文字和任何混合输入。 */
export function terminalChatScreen(buffer: ChatBuffer, rows: number): TerminalScreenLines {
  const lines = Array.from({ length: rows }, (_, row) =>
    buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? '')
  const bottom = lines.findLastIndex((line) => /^\s*─{8}/u.test(line))
  const row = terminalPromptTop(lines, bottom) + 1
  const text = lines[row]
  const prefix = text?.match(/^ *❯[ \u00a0](?=\S)/u)?.[0]
  if (!row || row >= bottom || !text || !prefix) return lines
  const line = buffer.getLine(buffer.baseY + row)
  if (!line) return lines
  // CLI 可用反色首字绘制光标。其余可见字符须全部带弱化属性，不按颜色或文案判断。
  const start = prefix.length
  const inverse = line.getCell(start)?.isInverse()
  if (!inverse && (buffer.cursorY !== row || buffer.cursorX !== start)) return lines
  let dim = false
  for (let y = row; y < bottom; y++) {
    const current = buffer.getLine(buffer.baseY + y)
    if (!current) return lines
    for (let x = y === row ? start : 0; x < current.length; x++) {
      const cell = current.getCell(x)
      if (!cell) return lines
      if (!cell.getChars().trim()) continue
      if (cell.isDim()) dim = true
      else if (y !== row || x !== start || !inverse) return lines
    }
  }
  if (!dim) return lines
  // 续行开头的缩进由 CLI 补上。中日韩文字之间折行不加空格。
  const suggestion = [text.slice(start), ...lines.slice(row + 1, bottom)].map((part) => part.trim()).filter(Boolean)
    .reduce((joined, part) => joined + (/[\x21-\x7e]$/u.test(joined) && /^[\x21-\x7e]/u.test(part) ? ' ' : '') + part, '')
  lines[row] = prefix
  lines.fill('', row + 1, bottom)
  return suggestion ? Object.assign(lines, { suggestion }) : lines
}
