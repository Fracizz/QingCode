// CLI 没有经 OSC 7501 自报时，Agent 终端的状态推断：标题标记、输出节奏、对话框文字与"运行后转为空闲即完成"。
// 思路参考 Orca（MIT）：src/shared/agent-status/title 的标题标记分类、
// src/main/runtime/terminal/wait/claude-open-dialog-hold.ts 的对话框识别，按本项目风格重写并大幅简化。
// 背景：Claude 要等终端应答 `OSC 7501;?` 才自报，Windows ConPTY 会丢弃输入里的应答，且没有进程级强制开关，
// 只能靠标题与输出推断。合规：只读输出，不写入任何输入（docs/agent-adapters.md §2.2）。
// 日志约束：标题与屏幕文字可能含提示词内容，本文件不输出任何日志。
import type { AgentKind } from '@qn/protocol'
import { isTerminalReply } from './claudeHookStatus'
import type { TermAgentBlockKind, TermAgentState } from './types'

/** 标题标记的分类；null 表示标题不是 Agent 状态标记（如 Shell 自己的标题）。 */
export type TitleActivity = 'working' | 'idle' | null

// Claude 2.1.228 起工作中标题前缀为 ◐◑（U+25D0–25D3），更早为盲文转圈；空闲或等待用户时为 ✳。
const QUARTER_CIRCLE_RE = /^[◐-◓]/u
const BRAILLE_RE = /^[⠀-⣿]/u
const CLAUDE_IDLE = '✳'

/** 按标题开头的状态标记分类。其他 Agent 只认通用的盲文转圈，不从标题推断空闲。 */
export function classifyAgentTitle(kind: AgentKind, title: string): TitleActivity {
  const head = title.trimStart()
  if (QUARTER_CIRCLE_RE.test(head) || BRAILLE_RE.test(head)) return 'working'
  if (kind === 'claude' && head.startsWith(CLAUDE_IDLE)) return 'idle'
  return null
}

const TITLE_PREFIXES = ['\x1b]0;', '\x1b]2;'] as const
const MAX_TITLE = 1024

/** 流式提取 OSC 0/2 标题（BEL 或 ST 结尾），跨分块续接；返回本块里出现的标题，按顺序。 */
export function createTitleScanner(): (data: string) => string[] {
  let pending = ''
  return (data) => {
    const combined = pending + data
    pending = ''
    const titles: string[] = []
    let cursor = 0
    while (cursor < combined.length) {
      const start = combined.indexOf('\x1b]', cursor)
      if (start === -1) break
      const kind = combined.slice(start, start + 4)
      if (kind.length < 4) {
        pending = combined.slice(start)
        break
      }
      if (!TITLE_PREFIXES.includes(kind as (typeof TITLE_PREFIXES)[number])) {
        cursor = start + 2
        continue
      }
      const bodyStart = start + 4
      let end = -1
      let length = 0
      for (let index = bodyStart; index < combined.length && index <= bodyStart + MAX_TITLE; index++) {
        const code = combined.charCodeAt(index)
        if (code === 0x07) { end = index; length = 1; break }
        if (code === 0x1b && index + 1 < combined.length) { end = index; length = combined.charCodeAt(index + 1) === 0x5c ? 2 : 1; break }
        if (code === 0x1b) break
      }
      if (end === -1) {
        // 终止符还没到：未超限时留到下一块，超限则丢弃这条
        if (combined.length - bodyStart <= MAX_TITLE) pending = combined.slice(start)
        cursor = combined.length
        break
      }
      titles.push(combined.slice(bodyStart, end))
      cursor = end + length
    }
    return titles
  }
}

// eslint-disable-next-line no-control-regex
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g
// eslint-disable-next-line no-control-regex
const CURSOR_FORWARD_RE = /\x1b\[\d*C/g
// eslint-disable-next-line no-control-regex
const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g
// eslint-disable-next-line no-control-regex
const ESC_RE = /\x1b[@-_]?/g

/** 去掉控制序列，只留可见文字；光标右移按空格处理，避免词被粘在一起。 */
export function visibleText(data: string): string {
  return data.replace(OSC_RE, '').replace(CURSOR_FORWARD_RE, ' ').replace(CSI_RE, '').replace(ESC_RE, '')
}

/** 对话框只画在屏幕底部，看最近这么多可见字符即可。 */
const TAIL_CHARS = 2000
// Claude 选项列表：当前项以 ❯ 开头，如「❯ 1. Yes」。
const CURSORED_OPTION_RE = /❯\s*\d+\.\s/u
const DIALOG_FOOTER_RE = /Enter to select|Esc to cancel/
const PERMISSION_RE = /Do you want to/

/** 识别 Claude 正在等待用户的对话框：带"是否继续"的为审批，其余选项框为提问。 */
export function detectClaudeDialog(tail: string): TermAgentBlockKind | null {
  if (!CURSORED_OPTION_RE.test(tail) && !DIALOG_FOOTER_RE.test(tail)) return null
  return PERMISSION_RE.test(tail) ? 'permission' : 'question'
}

export type InferredStatus = { state: TermAgentState; kind?: TermAgentBlockKind }

/** 单个 Agent 终端的推断状态。由 manager 在没有 OSC 7501 根记录时使用。 */
export class AgentStatusInference {
  private readonly scanTitles = createTitleScanner()
  /** 最近一次可识别的标题标记；Shell 等其他标题出现时清空，退回输出节奏 */
  title: TitleActivity = null
  /** 最近一次转为不工作后的可见输出，用来识别对话框 */
  private tail = ''
  /** 工作中最后一块输出的可见文字 */
  private lastWorkingText = ''
  /** 用户提交过输入（回车）：此后从工作转为空闲才算一轮完成，避免启动重绘被当成完成 */
  private submitted = false
  /** 本轮提交后出现过工作状态：对话框只在 Agent 运行途中弹出才算等待，排除用户自己打开的选择菜单 */
  private workedSinceSubmit = false
  private lastWorking = false
  private done = false

  /** 读入一块输出；推断结果可能变化时返回 true。 */
  output(kind: AgentKind, text: string, cadenceBusy: boolean): boolean {
    let changed = false
    for (const title of this.scanTitles(text)) {
      const next = classifyAgentTitle(kind, title)
      if (next !== this.title) changed = true
      this.title = next
    }
    if (this.working(cadenceBusy)) {
      // 工作中的输出不参与对话框识别，只记下最后一块：对话框可能先画出、标题随后才转为空闲，
      // 转为空闲时以这一块开头，不必等下一次重绘才识别出来。
      this.tail = ''
      this.lastWorkingText = visibleText(text).slice(-TAIL_CHARS)
      return changed
    }
    if (this.lastWorkingText) {
      this.tail = this.lastWorkingText
      this.lastWorkingText = ''
    }
    if (kind !== 'claude' || this.title !== 'idle') return changed
    const before = detectClaudeDialog(this.tail)
    this.tail = (this.tail + visibleText(text)).slice(-TAIL_CHARS)
    return changed || detectClaudeDialog(this.tail) !== before
  }

  /** 记录用户输入。回车、Esc 或数字键都可能回答了对话框，清空已识别的文字。 */
  input(data: string): void {
    // 终端自动回复的查询应答、焦点进出与方向键不代表用户处理了结果。
    if (!isTerminalReply(data)) this.done = false
    if (data.includes('\r')) {
      this.submitted = true
      this.workedSinceSubmit = false
    }
    if (data.includes('\r') || data === '\x1b' || /^\d$/.test(data)) {
      this.tail = ''
      this.lastWorkingText = ''
    }
  }

  /** 进程退出或终端复位时清空推断。 */
  reset(): void {
    this.title = null
    this.tail = ''
    this.lastWorkingText = ''
    this.submitted = false
    this.workedSinceSubmit = false
    this.lastWorking = false
    this.done = false
  }

  private working(cadenceBusy: boolean): boolean {
    // 有可识别的标题标记时以它为准：Claude 对话框的倒计时会持续输出，按节奏会误判为运行中。
    return this.title !== null ? this.title === 'working' : cadenceBusy
  }

  /** 当前推断状态。多次调用结果一致；工作转为空闲的那一刻记下完成。 */
  resolve(kind: AgentKind, cadenceBusy: boolean): InferredStatus {
    const working = this.working(cadenceBusy)
    if (working) {
      this.done = false
      if (this.submitted) this.workedSinceSubmit = true
    } else if (this.lastWorking && this.submitted) {
      this.done = true
    }
    this.lastWorking = working
    if (working) return { state: 'working' }
    if (kind === 'claude' && this.title === 'idle' && this.workedSinceSubmit) {
      const dialog = detectClaudeDialog(this.tail)
      if (dialog) return { state: 'blocked', kind: dialog }
    }
    return { state: this.done ? 'done' : 'idle' }
  }
}
