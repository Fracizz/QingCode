import type { TermAgentStatus, TerminalChatInputParams, TerminalChatReadResult } from '@qn/protocol'
import { visibleText } from './agentInference'
import type { ClaudeHookEvent } from './claudeHookStatus'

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
    if (!this.tool) return
    this.tail = (this.tail + visibleText(text).replace(/\s/gu, '')).slice(-8192)
  }

  current(status: TermAgentStatus | undefined, seq: number): Gate | undefined {
    if (status?.source !== 'hook' || seq <= this.used) return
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
    if (value === 'cancel') key = '\x1b'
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
