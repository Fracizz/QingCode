import { claudePrompt } from './terminalChat'

type RewindStep = 'list' | 'confirm'

/** 只认屏幕末尾完整的原生回退菜单。list 为历史消息列表，confirm 为选中消息后的恢复范围。 */
export function terminalRewindStep(lines: readonly string[] | null): RewindStep | undefined {
  if (!lines) return
  const border = lines.findLastIndex((line) => /^▔{8,}$/u.test(line.trim()))
  if (border < 0) return
  const body = lines.slice(border + 1).map((line) => line.trim()).filter(Boolean)
  if (body[0] !== 'Rewind') return
  const footer = body.at(-1)!
  if (/\besc to go back$/iu.test(footer)) return 'confirm'
  if (/\besc to cancel$/iu.test(footer)) return 'list'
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
