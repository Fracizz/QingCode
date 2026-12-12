import { t } from '../../protocol/src/i18n'
import type { TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import { effortLabel } from './modelText'
import { stripUserAttachmentNotes } from './userText'
import type { ItemView } from './conversationState'

type Tool = Extract<TerminalTranscriptEntry, { kind: 'tool' }>
type ToolResult = Extract<TerminalTranscriptEntry, { kind: 'toolResult' }>
type ToolItem = Extract<ItemView, { kind: 'command' | 'fileChange' | 'other' }>

function toolItem(tool: Tool, result: ToolResult | undefined): ToolItem {
  const status = result?.interrupted ? 'interrupted' : result?.failed ? 'failed' : result ? 'completed' : 'inProgress'
  if (tool.command !== undefined) {
    return {
      kind: 'command', id: tool.id, command: tool.command, cwd: tool.cwd, status,
      output: result?.text ?? '', exitCode: result?.exitCode,
    }
  }
  const resolved = result?.change
  const change = resolved ?? tool.change
  if (change) {
    const preview = tool.change?.kind === change.kind ? tool.change?.diff : undefined
    const diff = resolved?.diff ?? (status === 'completed' || status === 'inProgress' ? preview : undefined)
    return {
      kind: 'fileChange', id: tool.id, status,
      changes: [{ path: change.path, kind: change.kind, diff, authoritativeDiff: resolved?.authoritativeDiff }],
    }
  }
  return {
    kind: 'other', id: tool.id, type: 'dynamicToolCall', summary: tool.name, status,
    toolDetails: { name: tool.name, result: result?.text ?? '' },
  }
}

/** 将按文件顺序拼接的分页映射到现有的聊天条目。 */
export function terminalTranscriptItems(entries: readonly TerminalTranscriptEntry[]): ItemView[] {
  const results = new Map<string, ToolResult>()
  const seenResults = new Set<string>()
  for (const entry of entries) {
    if (entry.kind !== 'toolResult' || seenResults.has(entry.id)) continue
    seenResults.add(entry.id)
    results.set(entry.toolId, entry)
  }

  const items: ItemView[] = []
  const seenRows = new Set<string>()
  const seenBlocks = new Set<string>()
  const seenTools = new Set<string>()
  const pending: ToolItem[] = []
  for (const entry of entries) {
    if (seenRows.has(entry.id)) continue
    seenRows.add(entry.id)
    switch (entry.kind) {
      case 'user': {
        pending.length = 0
        const images = entry.imageCount ? t('图片附件（{count}）', { count: entry.imageCount }) : ''
        // CLI 给图片添加编号，QingCode 另附文件名说明。仅在有真实图片时去掉这两层标记。
        const body = entry.imageCount
          ? stripUserAttachmentNotes(entry.text.replace(/^(?:\[Image #\d+\]\s*)+/u, ''))
          : entry.text
        const text = [body, images].filter(Boolean).join('\n\n')
        if (text) items.push({ kind: 'user', id: entry.id, text, sentAt: entry.sentAt })
        break
      }
      case 'assistant':
      case 'thinking': {
        // Claude 会用同一个 API 消息 ID 分行写各个内容块，续接也可能重写相同的块。
        if (entry.messageId) {
          const key = JSON.stringify([entry.messageId, entry.kind, entry.text])
          if (seenBlocks.has(key)) break
          seenBlocks.add(key)
        }
        items.push(entry.kind === 'assistant'
          ? { kind: 'agent', id: entry.id, text: entry.text, streaming: false, ...(entry.model ? { model: entry.model } : {}) }
          : { kind: 'reasoning', id: entry.id, summary: entry.text, streaming: false })
        break
      }
      case 'tool': {
        if (seenTools.has(entry.toolId)) break
        seenTools.add(entry.toolId)
        const item = toolItem(entry, results.get(entry.toolId))
        items.push(item)
        if (item.status === 'inProgress') pending.push(item)
        break
      }
      case 'modelSwitch':
      case 'effortSwitch':
        items.push({
          kind: 'notice', id: entry.id,
          text: entry.kind === 'modelSwitch' ? t('模型已切换为 {model}', { model: entry.model })
            : t('思考强度已切换为{effort}', { effort: effortLabel(entry.effort) }),
        })
        break
      case 'compaction':
        pending.length = 0
        items.push({ kind: 'other', id: entry.id, type: 'contextCompaction', summary: t('已压缩对话上下文'), status: 'completed' })
        break
      case 'interruption':
        for (const item of pending) item.status = 'interrupted'
        pending.length = 0
        items.push({ kind: 'notice', id: entry.id, text: t('本轮已中断'), tone: 'info', persistent: true })
        break
      case 'toolResult':
        break
    }
  }
  return items
}
