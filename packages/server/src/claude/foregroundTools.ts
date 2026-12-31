/**
 * Tracks the main agent's unfinished tool calls and picks the ones that can move to the background,
 * so Claude reads a pending steer without waiting for a long command or subagent. No I/O.
 */
import { asRecord, scalarText, type Json } from '../agentV2'
import { isBashTool } from './toolItems'

interface ToolCall {
  /** API message that issued the call; calls of one message run as a batch. */
  batch: string
  movable: boolean
}

export class ForegroundTools {
  private readonly calls = new Map<string, ToolCall>()
  /** The main agent's message that is still streaming; it can still add calls to its batch. */
  private streaming: string | null = null

  /** Returns true when a message may have made another call movable. */
  observe(message: Json): boolean {
    if (message.type === 'system') return message.subtype === 'task_started'
    // A subagent's own tools do not block the main agent; its Agent call does.
    if (message.parent_tool_use_id) return false
    if (message.type === 'result') {
      this.calls.clear()
      this.streaming = null
      return false
    }
    if (message.type === 'stream_event') {
      const event = asRecord(message.event)
      if (event?.type === 'message_start') {
        // Claude only starts another reply once every earlier call has a result.
        this.calls.clear()
        this.streaming = scalarText(asRecord(event.message)?.id) || null
      } else if (event?.type === 'message_stop') {
        this.streaming = null
        return this.calls.size > 0
      }
      return false
    }
    const body = asRecord(message.message)
    const blocks = Array.isArray(body?.content) ? body.content.map(asRecord) : []
    let changed = false
    for (const block of blocks) {
      if (message.type === 'assistant' && block?.type === 'tool_use') {
        const id = scalarText(block.id)
        const name = scalarText(block.name)
        if (!id) continue
        this.calls.set(id, {
          batch: scalarText(body?.id),
          movable: (isBashTool(name) || name === 'Agent' || name === 'Task') &&
            asRecord(block.input)?.run_in_background !== true,
        })
        changed = true
      } else if (message.type === 'user' && block?.type === 'tool_result') {
        changed = this.calls.delete(scalarText(block.tool_use_id)) || changed
      }
    }
    return changed
  }

  /**
   * Claude starts the next call of a batch as soon as one moves to the background. Only the last
   * unfinished call of a batch may move, or a later call could run before the one it depends on ends.
   */
  movable(): string[] {
    const last = new Map<string, string>()
    for (const [id, call] of this.calls) last.set(call.batch, id)
    return [...last].flatMap(([batch, id]) =>
      batch !== this.streaming && this.calls.get(id)?.movable ? [id] : [])
  }
}
