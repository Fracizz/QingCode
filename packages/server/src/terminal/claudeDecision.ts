import { claudeTrustCursor, endsWithClaudeResumeOptions } from '@qn/protocol'
import type { TermAgentStatus, TerminalChatInputParams, TerminalChatReadResult } from '@qn/protocol'
import { visibleText } from './agentInference'
import type { ClaudeHookEvent } from './claudeHookStatus'
import { claudeSwitchTarget } from './commandPicker'

type Gate = NonNullable<TerminalChatReadResult['decision']>

// 审批由用户点选。仅对应当前帧的一次手势可写入，绝不拼接数字和回车。
// Auto 模式有两种早于 PermissionRequest 的面板，另需核对 CLI 本轮实际画出的指令。
export class ClaudeDecision {
  private question = false
  private permission = false
  private tool = false
  private tail = ''
  private used = 0
  private custom?: string
  private moving = false
  private output = ''
  /** CLI 自行弹出的恢复方式菜单没有 Hook。输出以完整选项结尾时打开，有人作答或会话继续后关闭。 */
  private resumeOpen = false
  /** 切换模型或思考强度前的重读历史确认框，同样没有 Hook。可能由终端里的命令打开，或聊天发起的命令已失去后续操作资格。 */
  private switchOpen = false
  /** CLI 启动时的信任菜单，值为光标所在选项。聊天移动光标后先记为 moving，看到重绘才更新。 */
  private trust?: 'no' | 'yes' | 'moving'

  get menuOpen(): boolean {
    return this.resumeOpen || this.switchOpen || !!this.trust
  }

  closeMenu() {
    this.resumeOpen = this.switchOpen = false
    this.trust = undefined
    this.output = ''
  }

  /** 用户在终端里按键。方向键只移动光标，菜单仍开着；其他按键可能已作答。 */
  takeOver(data?: string) {
    this.reset()
    if (!data || !/^(?:\x1b[[O][AB])+$/u.test(data)) this.closeMenu()
  }

  reset() {
    this.question = this.permission = this.tool = this.moving = false
    this.custom = undefined
    this.tail = ''
  }

  hook(event: ClaudeHookEvent) {
    if (event.agentId || event.name === 'Notification') return
    if (event.name === 'PermissionRequest' && this.tool && event.toolName !== 'AskUserQuestion') {
      this.permission = true
      return
    }
    this.reset()
    if (event.name !== 'PreToolUse' && event.name !== 'PermissionRequest') return
    this.question = event.toolName === 'AskUserQuestion'
    this.permission = !this.question && event.name === 'PermissionRequest'
    this.tool = !this.question
  }

  observe(text: string) {
    // 保留原始输出，控制序列被分块截断时也能还原。只在末尾出现底栏时才解析。
    this.output = (this.output + text).slice(-8192)
    if (this.trust) {
      const visible = visibleText(this.output)
      this.trust = claudeTrustCursor(visible) ?? claudeTrustCursor(visible, true) ?? this.trust
    } else if (!this.resumeOpen && this.output.slice(-512).includes('cancel')) {
      const visible = visibleText(this.output)
      this.resumeOpen = endsWithClaudeResumeOptions(visible)
      this.trust = claudeTrustCursor(visible)
      const compact = visible.replace(/\s/gu, '')
      this.switchOpen ||= !!(claudeSwitchTarget(compact, 'model') ?? claudeSwitchTarget(compact, 'effort'))
    }
    if (!this.tool) return
    this.tail = (this.tail + visibleText(text).replace(/\s/gu, '')).slice(-8192)
  }

  current(status: TermAgentStatus | undefined, seq: number): Gate | undefined {
    if (seq <= this.used) return
    // 菜单可能早于 SessionStart，状态只能由输出推断。运行中或有审批时不是这张菜单。
    const asking = status?.state === 'blocked' && status.source === 'hook'
    // 信任菜单出现在会话开始之前，移动光标的重绘可能被推断成运行中，只排除 Hook 报告的状态。
    if (this.trust && !asking && !(status?.state === 'working' && status.source === 'hook')) return { kind: 'trust', seq }
    if ((this.resumeOpen || this.switchOpen) && status?.state !== 'working' && !asking) return { kind: 'menu', seq }
    if (status?.source !== 'hook') return
    if (status.state === 'blocked' && status.kind === 'question' && this.question) return { kind: 'question', seq }
    const permission = status.state === 'blocked' && status.kind === 'permission'
    if (!this.tool || (!permission && status.state !== 'working')) return
    if (status.state === 'working' && this.tail.includes("Automodecan'tcheckactionsinthissession") &&
        /entertostayinautomode·shift\+tabtoleaveforaccepteditsmodeandstop·esctocancel$/iu.test(this.tail)) {
      return { kind: 'mode', seq }
    }
    if ((this.moving && /❯(?:Yes|No)?$/iu.test(this.tail)) || /thisoneneedsyourapprovalDoyouwanttoproceed\?(?:❯NoYes|No❯Yes)tabtoamend·esctocancel$/iu.test(this.tail)) {
      return { kind: 'binary', seq }
    }
    if (!this.moving && permission && this.permission) return { kind: 'permission', seq }
  }

  consume(p: TerminalChatInputParams, gate: Gate): Buffer | undefined {
    const value = p.text
    if (!value || gate.seq !== p.decisionSeq || gate.seq <= this.used) return
    let key: string | undefined
    if (gate.kind === 'menu') key = (this.resumeOpen ? /^[1-3]$/u : /^[12]$/u).test(value) ? value : undefined
    else if (gate.kind === 'trust') {
      // 默认选中「No, exit」。只有重绘确认光标已在「Yes」上才接受回车，移动和确认各写一次。
      if (value === 'cancel') key = '\x1b'
      if (value === 'down' && this.trust === 'no') key = '\x1b[B'
      if (value === 'confirm' && this.trust === 'yes') key = '\r'
    }
    else if (value === 'cancel') key = '\x1b'
    else if (gate.kind === 'mode') key = value === 'stay' ? '\r' : value === 'leave' ? '\x1b[Z' : undefined
    else if (gate.kind === 'binary') {
      // 移动原生光标和确认分两次用户操作，绝不在移动之后自动确认。
      key = value === 'up' ? '\x1b[A' : value === 'down' ? '\x1b[B' : value === 'confirm' ? '\r' : undefined
    } else if (/^[1-9]$/u.test(value)) key = value
    else if (gate.kind === 'question') {
      if (value === 'up') key = '\x1b[A'
      if (/^focusOther:[1-8]$/u.test(value)) key = '\x1b[B'.repeat(Number(value.at(-1)))
      if (value === 'previous') key = '\x1b[D'
      if (value === 'next') key = '\x1b[C'
      if (value === 'confirm') key = '\r'
      if (value === 'submitText' && this.custom === p.sendId) key = '\r'
      if (value.startsWith('text:')) {
        const body = value.slice(5)
        if (body.trim() && body.length <= 256 && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(body)) {
          key = '\x1b[200~' + body + '\x1b[201~'
        }
      }
    }
    if (!key) return
    this.used = gate.seq
    this.closeMenu()
    // 移动后菜单仍开着，旧画面不能再当作光标位置的依据。
    if (gate.kind === 'trust' && value === 'down') this.trust = 'moving'
    this.custom = value.startsWith('text:') ? p.sendId : undefined
    if (gate.kind === 'binary' && (value === 'up' || value === 'down')) {
      // 增量重画有时只有选中标记。没有新标记或完整面板时，不能再接受确认。
      this.moving = true
      this.tail = ''
    } else if (gate.kind === 'mode' && value === 'stay') {
      // 留在自动模式只关闭说明，接下来的单次审批仍要单独由用户确认。
      this.tail = ''
    } else if (gate.kind !== 'question' || value === 'cancel') this.reset()
    return Buffer.from(key)
  }
}
