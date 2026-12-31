import { lstat, open } from 'node:fs/promises'
import { asRecord, buildTurn, scalarText, type Json } from './agentV2'

const TAIL_BYTES = 128 * 1024

// Only preview a final assistant message. Never scan past a branch, rewind,
// unfinished message or tool call to display an older answer as the latest.
function lastAnswer(agent: 'claude' | 'pi', threadId: string, tail: string): string | undefined {
  const lines = tail.trimEnd().split('\n')
  for (let index = lines.length - 1; index >= 0; index--) {
    const entry = asRecord(JSON.parse(lines[index]!))
    if (!entry) return
    const message = asRecord(entry.message)
    if (agent === 'claude') {
      if (['file-history-snapshot', 'last-prompt', 'custom-title', 'ai-title'].includes(scalarText(entry.type))) continue
      if (entry.type !== 'assistant' || entry.sessionId !== threadId || entry.isSidechain || entry.parent_tool_use_id ||
          entry.isMeta || entry.isApiErrorMessage || message?.model === '<synthetic>' ||
          (message?.stop_reason != null && message.stop_reason !== 'end_turn')) return
    } else {
      if (entry.type === 'session_info') continue
      if (entry.type !== 'message' || message?.stopReason !== 'stop') return
    }
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) return
    const blocks = message.content.map(asRecord)
    if (blocks.some(block => block?.type !== 'text' && block?.type !== 'thinking')) return
    return blocks.filter(block => block?.type === 'text').map(block => scalarText(block?.text)).join('\n')
  }
}

/** The file comes from the provider's session index, never from request parameters. */
export async function savedReplyPreview(agent: 'claude' | 'pi', threadId: string, file: string | null | undefined): Promise<Json> {
  const empty = { data: [] }
  if (!file?.endsWith('.jsonl')) return empty
  try {
    if (!(await lstat(file)).isFile()) return empty
    const handle = await open(file, 'r')
    try {
      const { size } = await handle.stat()
      const start = Math.max(0, size - TAIL_BYTES)
      const buffer = Buffer.alloc(size - start)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start)
      if (bytesRead !== buffer.length) return empty
      if (agent === 'pi') {
        const head = start ? (await handle.read(Buffer.alloc(4096), 0, 4096, 0)).buffer : buffer
        const end = head.indexOf(10)
        if (end < 0) return empty
        const header = asRecord(JSON.parse(head.toString('utf8', 0, end)))
        if (header?.type !== 'session' || header.id !== threadId) return empty
      }
      const first = start ? buffer.indexOf(10) + 1 : 0
      if (start && !first) return empty
      const text = lastAnswer(agent, threadId, buffer.toString('utf8', first))
      if (!text?.trim()) return empty
      return { data: [buildTurn('preview', [{ id: 'preview-reply', type: 'agentMessage', text }], 'completed', null, 'history')] }
    } finally {
      await handle.close()
    }
  } catch {
    return empty
  }
}
