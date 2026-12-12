import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { isTerminalChatCommand, isTerminalModelId } from '@qn/protocol'
import type { TermAgentStatus, TerminalChatInputParams, TerminalChatReadParams } from '@qn/protocol'
import { isClaudeSessionId } from '../claude/transcriptPath'
import type { ClaudeHookEvent } from './claudeHookStatus'
import { parseTermId, termError, MAX_WRITE_BYTES } from './logic'

function invalid(): never {
  throw termError('params', '终端聊天请求无效，请切到终端检查')
}

export function parseChatRead(p: Record<string, unknown>): TerminalChatReadParams {
  const termId = parseTermId(p.termId, 'term.chatRead')
  const { sessionId, projectRoot, before, after } = p
  if (typeof sessionId !== 'string' || sessionId.length !== 36 || !isClaudeSessionId(sessionId) ||
      (projectRoot !== undefined && (typeof projectRoot !== 'string' || !projectRoot)) ||
      (before !== undefined && (typeof before !== 'string' || before.length > 1024)) ||
      (after !== undefined && (typeof after !== 'string' || after.length > 1024)) ||
      (after !== undefined && before !== undefined)) invalid()
  return { termId, sessionId, projectRoot, before, after }
}

export function parseChatInput(p: Record<string, unknown>): TerminalChatInputParams {
  const binding = parseChatRead(p)
  const { action, revision, sendId, text } = p
  if (typeof revision !== 'string' || typeof sendId !== 'string' || !sendId || sendId.length > 100 ||
      (action !== 'stop' && action !== 'command' && action !== 'paste' && action !== 'submit' && action !== 'image') ||
      (text !== undefined && typeof text !== 'string')) invalid()
  return { ...binding, action, revision, sendId, text }
}

function inputBytes({ action, text }: TerminalChatInputParams): Buffer {
  if (action === 'stop') return Buffer.from('\x1b')
  if (action === 'submit') return Buffer.from('\r')
  const body = text?.replace(/\r\n?/g, '\n')
  if (!body?.trim() || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(body) ||
    (action === 'command' ? !isTerminalChatCommand(body) : action === 'image' ? !path.isAbsolute(body) || /[\t\n]/u.test(body) || !/\.(?:png|jpe?g|gif|webp|bmp|ico|svg|avif|heic)$/iu.test(body) : /^[!/]/u.test(body.trimStart()))) invalid()
  const bytes = Buffer.from('\x1b[200~' + body + '\x1b[201~')
  if (bytes.length > MAX_WRITE_BYTES) invalid()
  return bytes
}

/** 每个 PTY 一份。保留未提交的输入归属，其他客户端只能在原终端中接管。 */
export class ClaudeTerminalChat {
  revision: string = randomUUID()
  submitted?: string
  private pending?: string
  confirmed?: string
  private model?: { id: string; at: number }
  ended = false
  private tail = ''
  private owner?: string
  private command = false

  constructor(readonly configDir?: string) {}

  // 恢复旧会话时，历史回复不能盖过 SessionStart。翻页和另一端滞后的增量也不能回退模型。
  currentModel(reported?: { id: string; at: number }): string | undefined {
    if (reported && (!this.model || reported.at >= this.model.at)) this.model = reported
    return this.model?.id
  }

  invalidate(): void {
    this.pending = undefined
    this.owner = undefined
    this.command = false
    this.revision = randomUUID()
  }

  exit() {
    this.confirmed = undefined
    this.ended = true
    this.invalidate()
  }

  // CLI 异常退出可能没有 SessionEnd，启动脚本在返回 Shell 前再发一个标记。
  output(text: string) {
    if (this.ended) return
    const marker = '\x1b]777;qn-claude-exit\x07'
    const combined = this.tail + text
    if (combined.includes(marker)) this.exit()
    this.tail = combined.slice(1 - marker.length)
  }

  hook(event: ClaudeHookEvent): void {
    if (this.ended || event.agentId) return
    if (event.name === 'SessionEnd' || (event.sessionId && event.sessionId !== this.confirmed)) this.model = undefined
    if (event.name === 'SessionStart' && event.model && isTerminalModelId(event.model)) {
      this.model = { id: event.model, at: Date.now() }
    }
    if (event.name === 'SessionEnd') {
      this.confirmed = undefined
      if (event.reason !== 'clear' && event.reason !== 'resume') this.ended = true
    }
    if (event.name === 'SessionStart' || event.name === 'UserPromptSubmit') this.confirmed = event.sessionId
    if (event.name === 'UserPromptSubmit') this.submitted = this.pending
    if (event.name === 'SessionStart' || event.name === 'SessionEnd') this.submitted = undefined
    this.invalidate()
  }

  input(p: TerminalChatInputParams, status: TermAgentStatus | undefined, write: (bytes: Buffer) => void) {
    const stop = p.action === 'stop'
    if (this.pending || this.confirmed !== p.sessionId || this.revision !== p.revision || !status || status.state === 'blocked' ||
      stop !== (status.state === 'working') || (this.owner && this.owner !== p.sendId) ||
      (this.owner && (p.action === 'command' || (this.command && p.action !== 'submit'))) ||
      (p.action === 'submit' && this.owner !== p.sendId)) invalid()
    const bytes = inputBytes(p)
    this.revision = randomUUID()
    this.owner = stop || p.action === 'submit' ? undefined : p.sendId
    // CLI 本地命令不产生 UserPromptSubmit，后续输入由空提示符和最新版本共同约束。
    if (p.action === 'submit' && !this.command) this.pending = p.sendId
    this.command = p.action === 'command'
    const revision = this.revision
    try {
      write(bytes)
    } catch (error) {
      this.invalidate()
      throw error
    }
    return { revision }
  }
}
