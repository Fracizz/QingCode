// 正在生成的回复：CLI 每写完几行就经官方 MessageDisplay Hook 上报一次，早于整段写入会话文件。
// 只在内存里保留当前一条，供聊天提前显示，不落盘、不写日志；历史始终以会话文件为准。
import type { ClaudeHookEvent } from './claudeHookStatus'

export type ClaudeMessageDelta = { messageId: string; index: number; text: string }

/** 超出后不再追加，避免异常输出占用内存和每次回读的流量。 */
const MAX_REPLY_CHARS = 128 * 1024

export class ClaudeLiveReply {
  private messageId?: string
  private parts: string[] = []
  private size = 0

  /** 当前回复；各批按序号拼接，缺了中间一批时只给出连续的部分。 */
  get current(): { id: string; text: string } | undefined {
    let text = ''
    for (let index = 0; this.parts[index] !== undefined; index++) text += this.parts[index]
    return this.messageId && text.trim() ? { id: this.messageId, text } : undefined
  }

  /** 读入主会话的 Hook；正文有变化时返回 true。 */
  hook(event: ClaudeHookEvent): boolean {
    if (event.agentId) return false
    if (event.name === 'MessageDisplay') return !!event.delta && this.append(event.delta)
    // 新一轮、工具调用和结束时，这条回复已写入会话文件或不再继续。
    if (event.name === 'UserPromptSubmit' || event.name === 'PreToolUse' || event.name === 'Stop' ||
        event.name === 'StopFailure' || event.name === 'SessionStart' || event.name === 'SessionEnd') return this.clear()
    return false
  }

  clear(): boolean {
    const had = this.messageId !== undefined
    this.messageId = undefined
    this.parts = []
    this.size = 0
    return had
  }

  private append({ messageId, index, text }: ClaudeMessageDelta): boolean {
    if (messageId !== this.messageId) {
      // 上一条或已撤下的回复可能有迟到的批次，只从第一批开始认新回复。
      if (index !== 0) return false
      this.clear()
      this.messageId = messageId
    }
    if (this.parts[index] !== undefined || this.size + text.length > MAX_REPLY_CHARS) return false
    this.parts[index] = text
    this.size += text.length
    return true
  }
}
