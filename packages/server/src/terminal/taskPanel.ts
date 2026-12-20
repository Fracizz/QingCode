import type { TerminalTaskAction } from '@qn/protocol'

const keys: Record<TerminalTaskAction, string> = { taskDown: '\x1b[B', taskOpen: '\r', taskStop: 'x', taskClose: '\x1b' }
/** CLI 面板的上边框，输入框和消息正文不使用这个字符画线。 */
const PANEL_BORDER = '▔'.repeat(8)

/**
 * 用户在聊天里停止一项后台任务时打开的 /tasks 面板。仅原发起人可在有限时间内操作，最多停止一次。
 * 选中的是哪一项由客户端按完整画面核对，目标要求该画面仍是最新一帧（screenSeq），面板一变就拒绝旧按键。
 */
export class TaskPanel {
  private readonly expires = Date.now() + 30_000
  private tail = ''
  private drawn = false
  private stopped = false

  constructor(private readonly sendId: string) {}

  observe(text: string): void {
    if (this.drawn) return
    const output = this.tail + text
    this.drawn = output.includes(PANEL_BORDER)
    this.tail = output.slice(1 - PANEL_BORDER.length)
  }

  consume(action: TerminalTaskAction, sendId: string): Buffer | undefined {
    if (sendId !== this.sendId || !this.drawn || Date.now() >= this.expires || (this.stopped && action !== 'taskClose')) return
    if (action === 'taskStop') this.stopped = true
    return Buffer.from(keys[action])
  }
}
