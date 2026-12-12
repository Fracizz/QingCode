export type MentionToken = { query: string; start: number; end: number }

/**
 * 光标前的 `@片段`：`@` 必须在行首或空白之后（排除邮箱 a@b.com），光标停在词尾才触发。
 * 已经插入过的带引号引用（`@"a b.ts"`）不再弹出候选。
 */
export function mentionToken(value: string, caret: number): MentionToken | null {
  const before = value.slice(0, caret)
  const after = value.slice(caret)
  if (after && !/^\s/.test(after)) return null
  const match = /(?:^|\s)@([^\s@"]*)$/.exec(before)
  if (!match) return null
  const query = match[1] ?? ''
  return { query, start: before.length - query.length - 1, end: caret }
}

/** 插入文本的形式：`@相对路径`；含空白时加引号，避免 Agent 把路径截断。 */
export function formatMention(relative: string): string {
  const normalized = relative.replace(/\\/g, '/')
  return /\s/.test(normalized) ? `@"${normalized}"` : `@${normalized}`
}

export function appendProjectMention(value: string, relative: string): string {
  const separator = value && !/\s$/.test(value) ? ' ' : ''
  return `${value}${separator}${formatMention(relative)} `
}

/** 用选中的路径替换当前 `@片段`，后面补一个空格方便继续输入；返回新文本与光标位置。 */
export function applyMention(
  value: string,
  token: MentionToken,
  relative: string,
): { value: string; caret: number } {
  const left = value.slice(0, token.start)
  const right = value.slice(token.end)
  const inserted = formatMention(relative)
  const spacer = /^\s/.test(right) ? '' : ' '
  const next = `${left}${inserted}${spacer}${right}`
  // 光标总是落在空白之后：停在 `@路径` 词尾会被 mentionToken 再次识别，菜单又弹出来。
  return { value: next, caret: left.length + inserted.length + 1 }
}
