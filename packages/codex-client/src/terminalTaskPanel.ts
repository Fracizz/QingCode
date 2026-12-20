// Claude CLI 的 /tasks 面板（2.1.353 实测）。列表按启动时间从新到旧排列，只有一项时直接进入详情。
export type TerminalTaskPanel =
  /** label：当前选中的运行中任务，长命令以省略号截断。选中「Earlier in this session」等其他行时留空。 */
  | { kind: 'list'; label?: string }
  | { kind: 'detail'; command: string; running: boolean }

const border = /^\s*(?:▔{8,}|─{8,})\s*$/u
/** 去掉空白后的命令，用于比较。 */
export const bareCommand = (text: string) => text.replace(/\s+/gu, '')

/** 面板是否还开着，只用来决定能否按 Esc 收起。矮屏放不下的详情可能缺少底栏。 */
export function isTaskPanelOpen(lines: readonly string[] | null): boolean {
  const top = lines?.findLastIndex((line) => border.test(line)) ?? -1
  return top >= 0 && lines![top]!.includes('▔')
}

/** 只认屏幕末尾的面板：列表须有完整底栏，详情须有底栏或命令之后的 Output 栏。其余画面返回 undefined，等下一帧。 */
export function terminalTaskPanel(lines: readonly string[] | null): TerminalTaskPanel | undefined {
  if (!lines) return
  const top = lines.findLastIndex((line) => border.test(line))
  if (top < 0) return
  const body = lines.slice(top + 1).map((line) => line.trimEnd())
  const rows = body.filter(Boolean)
  // 窄屏会把底栏折成两行。
  const footer = / · esc to close$/iu.test(rows.slice(-3).map((row) => row.trim()).join(' '))
  if (rows[0]?.trim() === 'Background') {
    if (!footer) return
    const selected = rows.filter((row) => /^\s*❯\s/u.test(row))
    if (selected.length !== 1) return
    const label = /^\s*❯\s+●\s+(\S.*?)\s{2,}running(?:\s·\s.*)?$/u.exec(selected[0]!)?.[1]
    return { kind: 'list', ...(label ? { label } : {}) }
  }
  const status = body.findIndex((line) => /^\s*Status:\s+\S/u.test(line))
  const start = body.findIndex((line) => /^\s*Command:\s+\S/u.test(line))
  if (status < 0 || start < status || !body.slice(0, status).some((line) => line.trim() === 'shell')) return
  const column = /^\s*Command:\s+/u.exec(body[start]!)![0].length
  const command = [body[start]!.slice(column)]
  // 续行与命令首行对齐，缩进更浅的一行是下一栏。
  for (const line of body.slice(start + 1)) {
    if (line && line.search(/\S/u) < column) break
    command.push(line.slice(column))
  }
  // 矮屏会裁掉底部，看到下一栏才说明命令已完整显示。
  if (!footer && body[start + command.length]?.trim() !== 'Output') return
  return { kind: 'detail', command: command.join('\n').trim(), running: /^\s*Status:\s+running$/u.test(body[status]!) }
}

/** 面板文字是否为这条命令。CLI 会折行、合并空白并截断长命令，比较时忽略空白，以省略号结尾的只比前缀。 */
export function matchesTaskCommand(shown: string, command: string): boolean {
  const text = bareCommand(shown)
  const full = bareCommand(command)
  return !!text && (text === full || (text.length > 1 && text.endsWith('…') && full.startsWith(text.slice(0, -1))))
}
