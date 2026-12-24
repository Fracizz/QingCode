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

type Stage = 'sideQuestion' | 'effort' | 'effortConfirm' | 'modelConfirm'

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

// 确认框约 230 个字符，叠在英文正文上时约有二十分之一恰好与原位置相同。
const SWITCH_MAX_MISSING = 24

// CLI 按光标位置局部重绘，空格常常由移列代替。只检查本次交互后输出的最后一个面板。
// 完整屏幕由客户端 xterm 复核，daemon 也要独立核对预期面板，不能凭 sendId 盲发按键。
function matchesPanel(stage: Stage, panel: string, moved: boolean): boolean {
  if (stage === 'effort') {
    // 终端会跳过与原屏相同的字符，宽屏用滑块、窄屏用当前档位与底栏交叉核对。
    const slider = panel.includes('▲') && (panel.includes('Smarter') || panel.includes('mediumhigh'))
    const single = /(?:‹(?:medium|high|xhigh|max)|low›)/u.test(panel)
    // Max 会另起几行提示，来回切换时 CLI 可能保留原底栏的整个方向键提示。
    const hints = /(?:←\/→toadjust|Mayuseexcessivetokens|tabtotoggle)/u.test(panel) ||
      (moved && (panel.includes('only·enterto') || matchesNarrowFooter(panel)))
    const footer = panel.slice(panel.lastIndexOf('·') + 1)
    return (slider || single) && /^Ef{1,2}ort?/u.test(panel) && !panel.includes('❯') && hints &&
      (panel.endsWith('tocancel') || (footer.endsWith('l') && matchesRedraw(footer, 'esctocancel', 4)))
  }
  const target = claudeSwitchTarget(panel, stage === 'modelConfirm' ? 'model' : 'effort')
  return !!target && isTerminalModelId(target)
}

/**
 * 去掉空白的输出以完整的重读历史确认框结尾时，返回目标名称。
 * 确认框覆盖在旧画面上，边框和正文里与原位置相同的字符都可能不重绘，所以从末尾按长度截取，不依赖边框定位。
 */
export function claudeSwitchTarget(text: string, setting: 'effort' | 'model'): string | undefined {
  // 两个选项和选中标记必须完整。窄屏底栏也可能复用上一个面板的字符，仍需等到 cancel 结束。
  const options = /❯1\.Yes,switchto([^❯]{1,256}?)2\.No,goback([a-z·]+cancel)$/iu.exec(text)
  if (!options || !matchesRedraw(options[2]!.toLowerCase(), 'entertoconfirm·esctocancel', 3)) return
  const target = options[1]!
  if (setting === 'effort' && !/^(?:low|medium|high|xhigh|max)$/u.test(target)) return
  const expected = claudeSwitchPrompt(setting, target).replace(/\s/gu, '')
  const panel = text.slice(0, -options[2]!.length) + options[2]!.toLowerCase()
  for (let missing = 0; missing <= SWITCH_MAX_MISSING; missing++) {
    const shown = panel.slice(missing - expected.length)
    // 必须从标题的第一个词开始并包含标题的问号（全文只有一个），不能靠缺字额度略过另一种标题。
    if (expected.slice(0, 6).includes(shown[0]!) && shown.includes('?') && matchesRedraw(shown, expected, SWITCH_MAX_MISSING)) return target
  }
}

// Windows ConPTY 会连同滑块重画相邻档位、费用说明和部分底栏，跳过与上一帧相同的字符。
const defaultHint = 'Thedefaulteffortforthismodel'
const maxHint = 'Mayuseexcessivetokensresultinginlongresponsetimesoroverthinking.Usesparinglyforthehardesttasks.'
const normalFooter = 'stousethissessiononly·entertosave·esctocancel'
const maxFooter = 'entertousethissessiononly·esctocancel'
const narrowLabels = ['low›', '‹medium›', '‹high›', '‹xhigh›', '‹max']

// 长对话中面板贴底。费用说明从两行变一行时标题会下移，ConPTY 只重画到说明，
// 原地保留 Ultracode 和按键提示。仅在已验证的窄屏菜单上接受相邻档位的完整标记和说明。
function matchesShiftedEffort(panel: string, expected: string | undefined): boolean {
  if (!expected || expected === '‹max') return false
  const title = /^Ef{1,2}ort?/u.exec(panel)
  if (!title || !panel.startsWith(expected, title[0].length)) return false
  const hint = panel.slice(title[0].length + expected.length)
  if (matchesRedraw(hint, defaultHint, 5)) return true
  const estimate = /^~\d+(?:\.\d+)?[x×](.+)$/u.exec(hint)
  return !!estimate && matchesEstimate(estimate[1]!)
}

// 窄屏切出最高档时方向键行可能完全不重绘，费用与底栏各自复用上一帧的同位字符。
function matchesEstimate(text: string): boolean {
  return ['low', 'medium', 'high', 'xhigh', 'max'].some((level) =>
    matchesRedraw(text, 'theestimatedcostof' + level + '(thedefault)', 5))
}

function matchesNarrowFooter(panel: string): boolean {
  const parts = /^Ef{1,2}ort?‹(?:medium|high|xhigh)›~\d+(?:\.\d+)?[x×]([a-z]+\([a-z]+\))([a-z·]+)$/u.exec(panel)
  return !!parts && matchesEstimate(parts[1]!) && matchesRedraw(parts[2]!, normalFooter, 9)
}

function matchesEffortMove(text: string, showsEstimate: boolean): boolean {
  const marker = /^(?:─*▲─*(?:lowmedium|mediumhigh|highxhigh|xhighmax)?|‹(?:medium|high|xhigh|x)?›?|(?:low|medium|high|xhigh)›)/u.exec(text)
  if (!marker) return false
  const suffix = text.slice(marker[0].length)
  if (!suffix || matchesRedraw(suffix, defaultHint, 5)) return true
  if (showsEstimate && /^~?\d{1,3}(?:\.\d{1,2})?[x×]?$/u.test(suffix)) return true
  const cost = /^~\d+(?:\.\d+)?[x×]/u.exec(suffix)?.[0]
  if (cost) {
    const rest = suffix.slice(cost.length)
    const footer = rest.includes('·') ? normalFooter : ''
    return ['low', 'medium', 'high', 'xhigh', 'max'].some((level) =>
      matchesRedraw(rest, 'theestimatedcostof' + level + '(thedefault)' + footer, footer ? 9 : 5))
  }
  const warning = suffix.replace(/\(~\d+(?:\.\d+)?[x×]\)/u, '')
  return warning.endsWith('cancel') && matchesRedraw(warning, maxHint + maxFooter, 12)
}

/** 仅原命令发起人可在有限时间内继续同一菜单，每一步还需通过聊天的输入版本和 Hook 校验。 */
export class CommandPicker {
  private readonly expires = Date.now() + 120_000
  private output = ''
  private moved = false
  private expectedNarrow?: string
  private showsEstimate = false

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
    let text = visibleText(this.output.replace(/\x1b\(B|\x0f/gu, '')).replace(/\s/gu, '')
      .replace(/(?:Tab|Enter|Esc)(?=to)/gu, (key) => key.toLowerCase())
    // 高档位闪烁动画可能跨帧。只剥离滑块前和按键提示或倍率后的标签，动画本身不能当作移动。
    if (this.stage === 'effort') {
      text = text.replace(/^(?:max|[xhig\x08])+(?=─*▲|‹)/u, '').replace(/(?<=[\dl])(?:max|[xhig\x08])+$/u, '')
    }
    // 首次打开面板时，CLI 可能顺带重画屏幕顶部的 Logo 与版本横幅，它们排在完整底栏之后，不属于面板。
    if (this.stage === 'effort') text = text.replace(/(?<=l)[▐▛█▝▜▘]*ClaudeCodev\d+\.\d+\.\d+[^❯]{0,300}$/u, '')
    const panel = text.split(/▔+|─{8,}(?=Ef|Sw|Ch)/u).at(-1)!
    // 只接受用户关闭本次临时提问。其他面板、历史选择和分支快捷键均不代发。
    if (this.stage === 'sideQuestion') {
      if (action !== 'cancelPicker' || !panel.startsWith('/btw') || !panel.endsWith('esctoclose') || panel.includes('❯')) return
      return { bytes: Buffer.from(keys.cancelPicker) }
    }
    if (!this.moved || (!matchesEffortMove(text, this.showsEstimate) && !matchesShiftedEffort(panel, this.expectedNarrow))) {
      if (!matchesPanel(this.stage, panel, this.moved)) return
      this.showsEstimate = false
    }
    // 下一次移动可能只输出倍率差值。只从当前面板中已核对过的费用说明记录这一能力。
    const estimate = /~\d+(?:\.\d+)?[x×]([a-z]+\([a-z]+\))/u.exec(panel)
    if (this.stage === 'effort' && estimate && matchesEstimate(estimate[1]!)) this.showsEstimate = true
    if (action === 'confirmSwitch' && this.stage === 'effort') return
    if (action.startsWith('effort') && this.stage !== 'effort') return
    const bytes = Buffer.from(keys[action])
    if (action === 'confirmSwitch' || (action === 'cancelPicker' && this.stage !== 'effortConfirm')) return { bytes }
    this.output = ''
    this.moved = action === 'effortLeft' || action === 'effortRight'
    // 连续跨档时，中间一步可能只重绘一侧尖括号（如 xhigh → high 只输出 high›）。
    const current = narrowLabels.find((label) => panel.includes(label))
      ?? (this.expectedNarrow && !panel.includes('▲') ? this.expectedNarrow : undefined)
    const at = current ? narrowLabels.indexOf(current) : -1
    this.expectedNarrow = this.moved && at >= 0 ? narrowLabels[at + (action === 'effortLeft' ? -1 : 1)] : undefined
    this.stage = action === 'effortSession' ? 'effortConfirm' : 'effort'
    return { bytes, next: this }
  }
}
