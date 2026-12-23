import { isTerminalDirective, terminalSkillInvocation } from '../../protocol/src/terminalChat'
import { withoutTerminalImageMarkers, type TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import { claudePrompt } from './terminalChat'
import { bareCommand, matchesTaskCommand } from './terminalTaskPanel'

type RewindStep = 'list' | 'confirm'

/** 屏幕末尾面板里的各行，不含上边框。 */
export function rewindBody(lines: readonly string[] | null): string[] | undefined {
  const border = lines?.findLastIndex((line) => /^▔{8,}$/u.test(line.trim())) ?? -1
  if (border >= 0) return lines!.slice(border + 1).map((line) => line.trimEnd())
}

/** 只认屏幕末尾完整的原生回退菜单。list 为历史消息列表，confirm 为选中消息后的恢复范围。 */
export function terminalRewindStep(lines: readonly string[] | null): RewindStep | undefined {
  const body = rewindBody(lines)?.map((line) => line.trim()).filter(Boolean)
  if (body?.[0] !== 'Rewind') return
  const footer = body.at(-1)!
  if (/\besc to go back$/iu.test(footer)) return 'confirm'
  if (/\besc to cancel$/iu.test(footer)) return 'list'
}

/**
 * 比较两帧列表的光标位置时使用的内容，不含每条消息下方的文件改动。
 * CLI 先画出列表，稍后才补上这些说明，不能把它们的出现当成光标已移动。
 */
export function rewindListPosition(lines: readonly string[]): string {
  let detail = false
  return (rewindBody(lines) ?? []).filter((line) => {
    if (!line.trim() || /^\s*[↑↓]\s+\d+ more$/u.test(line)) {
      detail = false
      return !!line.trim()
    }
    const skip = detail && /^\s{4}\S/u.test(line)
    detail = !skip && /^(?:\s{4}|\s*❯\s+)\S/u.test(line)
    return !skip
  }).join('\n')
}

export type TerminalRewindMenu =
  /** selected：光标所在的消息，停在 (current) 时留空。above：光标上方依次向上的可见消息，more 表示上方还有未显示的。 */
  | { kind: 'list'; selected?: string; above: string[]; more: boolean }
  /** message：将恢复到其之前的那条消息。option：光标所在的恢复范围。 */
  | { kind: 'confirm'; message: string; option: string; options: string[] }

/** 读出回退菜单的光标位置（2.1.348、2.1.354 实测）。光标不唯一或缺少正文时返回 undefined，等下一帧。 */
export function terminalRewindMenu(lines: readonly string[] | null): TerminalRewindMenu | undefined {
  const kind = terminalRewindStep(lines)
  const body = rewindBody(lines)
  if (!kind || !body) return
  // 消息正文带左边框，其中的「❯」不是光标。
  const cursors = body.flatMap((line, index) => /^\s*❯\s/u.test(line) ? [index] : [])
  if (cursors.length !== 1) return
  const at = cursors[0]!
  const label = (line: string) => line.replace(/^\s*❯?\s+/u, '')
  if (kind === 'list') {
    const above: string[] = []
    let more = false
    let detail = false
    for (const line of body.slice(1, at)) {
      if (/^\s*↑\s+\d+ more$/u.test(line)) {
        more = true
        detail = false
      } else if (/^\s{4}\S/u.test(line)) {
        // 每条消息的首行是正文，紧接着的一行是文件改动。
        if (!detail) above.unshift(label(line))
        detail = !detail
      } else detail = false
    }
    const selected = label(body[at]!)
    return { kind, above, more, ...(selected === '(current)' ? {} : { selected }) }
  }
  const quote = body.flatMap((line) => /^\s*│/u.test(line) ? [line.replace(/^\s*│\s?/u, '')] : [])
  if (/^\(.* ago\)$|^\(just now\)$/u.test(quote.at(-1) ?? '')) quote.pop()
  const option = (line: string) => /^\s*(?:❯\s+)?\d+\.\s+(\S.*)$/u.exec(line)?.[1]
  const options = body.flatMap((line) => option(line) ?? [])
  const selected = option(body[at]!)
  if (quote.length && selected) return { kind, message: quote.join('\n'), option: selected, options }
}

/** 只恢复对话，不碰工作目录里的文件。 */
export const RESTORE_CONVERSATION = 'Restore conversation'

type UserEntry = Extract<TerminalTranscriptEntry, { kind: 'user' }>

const messageText = (entry: UserEntry) => withoutTerminalImageMarkers(entry.text, entry.imageCount ?? 0)
const withoutImages = (text: string) => text.replace(/\[Image #\d+\]\s*/gu, '')
const matchesEntry = (shown: string, entry: UserEntry) => {
  const text = withoutImages(shown)
  return matchesTaskCommand(text, withoutImages(messageText(entry))) || (!text.trim() && !messageText(entry).trim() && !!entry.imageCount)
}

/** 确认页的正文是否为这条消息。很长的消息会截断，此时只比省略号之前的部分。 */
export function matchesRewindMessage(shown: string, entry: UserEntry): boolean {
  if (matchesEntry(shown, entry)) return true
  const [start] = bareCommand(withoutImages(shown)).split('…', 1)
  return shown.includes('…') && start!.length > 1 && bareCommand(withoutImages(messageText(entry))).startsWith(start!)
}

/**
 * 从菜单底部逐条向上，按会话记录的顺序对到目标消息，正文相同的几条才不会选错。
 * up：继续上移。open：光标已在目标上。done：对话已退回到目标之前（如上次回退后没有发出），无须再退。
 * 顺序对不上时返回 undefined，不猜测。
 */
export function terminalRewindWalk(entries: readonly TerminalTranscriptEntry[], id: string, complete: boolean) {
  const users = entries.filter((entry): entry is UserEntry => entry.kind === 'user' && !entry.steering)
  const at = users.findIndex((entry) => entry.id === id)
  const target = users[at]
  if (!target) return
  // 从最近一条到目标。CLI 不列出 `!命令` 和部分本地命令，这些可以跳过。
  const expected = users.slice(at).reverse()
  const optional = (entry: UserEntry) => isTerminalDirective(entry.text, true) && !terminalSkillInvocation(entry.text)
  let next = 0
  let unknown = false
  const step = (menu: Extract<TerminalRewindMenu, { kind: 'list' }>): 'up' | 'open' | 'done' | undefined => {
    if (menu.selected === undefined) return 'up'
    let found = next
    while (found < expected.length && !matchesEntry(menu.selected, expected[found]!)) {
      // 最近几条可能已在终端里回退掉，会话记录要等下次提问才更新，因此第一条匹配可以从任意位置开始。
      // 之后漏掉普通消息说明菜单与记录不一致，不会再匹配到目标。
      if (found < expected.length - 1 && (next === 0 || optional(expected[found]!))) found++
      else found = expected.length
    }
    if (found === expected.length) {
      const previous = users[at - 1]
      // 下方有认不出的消息时，它可能就是目标的另一种显示，不能当成已退回。
      if (next === 0 && !unknown && previous && matchesEntry(menu.selected, previous)) return 'done'
      unknown = true
      return 'up'
    }
    if (found < expected.length - 1) {
      next = found + 1
      return 'up'
    }
    // 前面还有同文消息时，已退回过的菜单会让人误选更早的一条。核对上方同文消息的条数，看不全就放弃。
    let same = 0
    while (users[at - 1 - same] && matchesEntry(menu.selected, users[at - 1 - same]!)) same++
    let shown = 0
    while (menu.above[shown] !== undefined && matchesEntry(menu.above[shown]!, target)) shown++
    if (same !== shown || (same > 0 && ((same === at && !complete) || (shown === menu.above.length && menu.more)))) return
    return 'open'
  }
  return { target, step }
}

/** 收起终端时 /rewind 可能刚写出，菜单还没画出来。 */
const OPEN_GRACE_MS = 1000
const STEP_TIMEOUT_MS = 3000

/**
 * 用户收起终端即放弃回退：逐级按 Esc 退出菜单，不选择任何历史或恢复范围。
 * 空输入框里连按两次 Esc 会重新打开菜单，所以每次按键前都要认出菜单，且上一次按键已生效。
 * 返回 true 表示已有结论，false 表示中途取消（断线、重新展开终端），由调用方在恢复后再次收起。
 */
export async function closeTerminalRewind(
  screen: () => string[] | null, pressEscape: () => void, cancelled: () => boolean,
): Promise<boolean> {
  let pressed: RewindStep | undefined
  let deadline: number | undefined
  for (;;) {
    if (cancelled()) return false
    const lines = screen()
    // 断线或回放期间读不到画面，从第一帧可读画面开始计时。
    if (lines) {
      const now = Date.now()
      deadline ??= now + OPEN_GRACE_MS
      const step = terminalRewindStep(lines)
      if (step && step !== pressed && pressed !== 'list') {
        pressEscape()
        pressed = step
        deadline = now + STEP_TIMEOUT_MS
      } else if ((pressed && !step && claudePrompt(lines) !== null) || now >= deadline) return true
    }
    await new Promise((resolve) => setTimeout(resolve, 80))
  }
}
