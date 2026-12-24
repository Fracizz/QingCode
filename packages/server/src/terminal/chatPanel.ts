import type { TerminalRewindAction, TerminalTaskAction } from '@qn/protocol'

type PanelAction = TerminalTaskAction | TerminalRewindAction

const keys: Record<PanelAction, string> = {
  taskDown: '\x1b[B', taskOpen: '\r', taskStop: 'x', taskClose: '\x1b',
  rewindUp: '\x1b[A', rewindOpen: '\r', rewindDown: '\x1b[B', rewindRestore: '\r', rewindClear: '\x03', rewindClose: '\x1b',
}
/**
 * 每一步之后还能按的键。停止和恢复各最多一次。回退菜单里两次回车含义不同：第二次会直接确认恢复范围，
 * 因此打开范围只许一次；恢复后菜单已关闭，只能清除 CLI 退回输入框的原文，不能再按 Esc。
 */
const steps = {
  tasks: { start: ['taskDown', 'taskOpen', 'taskStop', 'taskClose'], taskStop: ['taskClose'] },
  rewind: {
    start: ['rewindUp', 'rewindOpen', 'rewindClose'], rewindOpen: ['rewindDown', 'rewindRestore', 'rewindClose'],
    rewindRestore: ['rewindClear'], rewindClear: [],
    // 恢复范围里按 Esc 会先回到消息列表，还要能再按一次。
    rewindClose: ['rewindClose'],
  },
} satisfies Record<string, { start: PanelAction[] } & { [K in PanelAction]?: PanelAction[] }>
/** 回退要逐条上移到较早的消息，比停止任务多留一些时间。 */
const HOLD_MS = { tasks: 30_000, rewind: 60_000 }
/**
 * 任务详情每秒只改写运行时长的几位数字，链路往返超过一秒时客户端核对的画面总会落后几帧。
 * 其间的输出全是移动光标和时长时，面板内容没有变，停止键仍可放行。清行、清屏或其他文字都不算。
 */
export function isTaskClockRedraw(output: string): boolean {
  return /^[\d hms]*$/u.test(output.replace(/\x1b\[(?:[\d;]*[A-Hfdm]|\?\d+[hl])|[\b\r\n]/gu, ''))
}

/**
 * 等待审批或回答时，CLI 仍让正文前的圆点不停闪烁。只有移动光标、配色和这个圆点的输出不改变面板，
 * 客户端看到的仍是同一张。清行、清屏、连续空格（可能擦掉文字）、选中标记或其他文字都不算。
 */
export function isBulletBlink(output: string): boolean {
  return !/ {3}/u.test(output) && /^[ ●⏺]*$/u.test(output.replace(/\x1b\[(?:[\d;]*[A-Hfm]|\?(?:25|2026)[hl])|\r/gu, ''))
}

/** CLI 面板的上边框，输入框和消息正文不使用这个字符画线。 */
const PANEL_BORDER = '▔'.repeat(8)

/**
 * 用户在聊天里停止后台任务时打开的 /tasks 面板，或编辑消息时打开的回退菜单。仅原发起人可在有限时间内操作。
 * 选中的是哪一项由客户端按完整画面核对，目标要求该画面仍是最新一帧（screenSeq），面板一变就拒绝旧按键。
 * 唯一例外是停止键：其后只有运行时长在跳动时仍算同一帧。
 */
export class ChatPanel {
  private readonly expires: number
  private tail = ''
  private drawn = false
  private allowed: readonly PanelAction[]

  constructor(private readonly sendId: string, private readonly kind: keyof typeof steps) {
    this.expires = Date.now() + HOLD_MS[kind]
    this.allowed = steps[kind].start
  }

  observe(text: string): void {
    if (this.drawn) return
    const output = this.tail + text
    this.drawn = output.includes(PANEL_BORDER)
    this.tail = output.slice(1 - PANEL_BORDER.length)
  }

  consume(action: PanelAction, sendId: string): Buffer | undefined {
    if (sendId !== this.sendId || !this.drawn || Date.now() >= this.expires || !this.allowed.includes(action)) return
    const next: { [K in PanelAction]?: readonly PanelAction[] } = steps[this.kind]
    this.allowed = next[action] ?? this.allowed
    return Buffer.from(keys[action])
  }
}
