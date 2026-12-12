import { claudeSwitchPrompt, isTerminalModelId, type TerminalCommandPickerAction } from '@qn/protocol'
import { visibleText } from './agentInference'

// 确认只选第一项，绝不派发任意回车。强度只保存到本会话。
const keys: Record<TerminalCommandPickerAction, string> = {
  effortLeft: '\x1b[D',
  effortRight: '\x1b[C',
  effortSession: 's',
  confirmSwitch: '1',
  cancelPicker: '\x1b',
}

export function isPickerAction(action: unknown): action is TerminalCommandPickerAction {
  return typeof action === 'string' && Object.hasOwn(keys, action)
}

type Stage = 'effort' | 'effortConfirm' | 'modelConfirm'

// 局部重绘会跳过与原屏相同的字符。只允许少量缺字，不能插入、替换或调换文字。
function matchesRedraw(text: string, expected: string, maxMissing: number): boolean {
  if (text.length > expected.length || expected.length - text.length > maxMissing) return false
  let offset = 0
  for (const char of text) {
    const index = expected.indexOf(char, offset)
    if (index < 0) return false
    offset = index + 1
  }
  return true
}

// CLI 按光标位置局部重绘，空格常常由移列代替。只检查本次交互后输出的最后一个面板。
// 完整屏幕由客户端 xterm 复核，daemon 也要独立核对预期面板，不能凭 sendId 盲发按键。
function matchesPanel(stage: Stage, text: string, moved: boolean): boolean {
  const panel = text.split(/▔+|─{8,}(?=Ef|Sw|Ch)/u).at(-1)!
  if (stage === 'effort') {
    // 终端会跳过与原屏相同的字符，宽屏用滑块、窄屏用当前档位与底栏交叉核对。
    const slider = panel.includes('▲') && (panel.includes('Smarter') || panel.includes('mediumhigh'))
    const single = /(?:‹(?:medium|high|xhigh|max)|low›)/u.test(panel)
    // Max 会另起几行提示，来回切换时 CLI 可能保留原底栏的整个方向键提示。
    const hints = /(?:←\/→toadjust|Mayuseexcessivetokens|tabtotoggle)/u.test(panel) ||
      (moved && panel.includes('only·enterto'))
    const footer = panel.slice(panel.lastIndexOf('·') + 1)
    return (slider || single) && /^Ef{1,2}ort?/u.test(panel) && !panel.includes('❯') && hints &&
      (panel.endsWith('tocancel') || (footer.endsWith('l') && matchesRedraw(footer, 'esctocancel', 4)))
  }
  // 两个选项和选中标记必须完整。窄屏底栏也可能复用上一个面板的字符，仍需等到 cancel 结束。
  const options = /❯1\.Yes,switchto(.{1,256}?)2\.No,goback([a-z·]+cancel)$/u.exec(panel)
  if (!options || !matchesRedraw(options[2]!, 'entertoconfirm·esctocancel', 3)) return false
  const target = options[1]!
  if (!isTerminalModelId(target)) return false
  if (stage === 'effortConfirm' && !/^(?:low|medium|high|xhigh|max)$/u.test(target)) return false
  const expected = claudeSwitchPrompt(stage === 'modelConfirm' ? 'model' : 'effort', target)
  return matchesRedraw(panel, expected.replace(/\s/gu, ''), 12)
}

/** 仅原命令发起人可在有限时间内继续同一菜单，每一步还需通过聊天的输入版本和 Hook 校验。 */
export class CommandPicker {
  private readonly expires = Date.now() + 120_000
  private output = ''
  private moved = false

  constructor(private readonly sendId: string, private stage: Stage) {}

  observe(text: string): void {
    this.output = (this.output + text).slice(-8192)
  }

  get expired(): boolean {
    return Date.now() >= this.expires
  }

  consume(action: TerminalCommandPickerAction, sendId: string): { bytes: Buffer; next?: CommandPicker } | undefined {
    if (sendId !== this.sendId || this.expired) return
    // 局部重绘前可插入 ESC ( B 与 SI 恢复字符集，不能当成标题或滑块的一部分。
    const text = visibleText(this.output.replace(/\x1b\(B|\x0f/gu, '')).replace(/\s/gu, '')
    // 方向键后常常只重画一个三角和一段横线，窄屏还可能只重画单个左尖括号。
    const delta = this.moved && /^(?:─*▲─*|‹(?:medium|high|xhigh|x)?›?|(?:low|medium|high|xhigh)›)$/u.test(text)
    if (!delta && !matchesPanel(this.stage, text, this.moved)) return
    if (action === 'confirmSwitch' && this.stage === 'effort') return
    if (action.startsWith('effort') && this.stage !== 'effort') return
    const bytes = Buffer.from(keys[action])
    if (action === 'confirmSwitch' || (action === 'cancelPicker' && this.stage !== 'effortConfirm')) return { bytes }
    this.output = ''
    this.moved = action === 'effortLeft' || action === 'effortRight'
    this.stage = action === 'effortSession' ? 'effortConfirm' : 'effort'
    return { bytes, next: this }
  }
}
