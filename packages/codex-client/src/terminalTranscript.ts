import { t } from '../../protocol/src/i18n'
import { withoutTerminalImageMarkers, type TerminalSubagent, type TerminalTaskEnd, type TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import { terminalTaskCards } from './terminalTaskTree'
import { effortLabel } from './modelText'
import { stripUserAttachmentNotes } from './userText'
import type { ItemView } from './conversationState'
import type { PlanView } from './plan'
import { USER_PACED_TOOLS, type StepTiming } from './stepTiming'

type Tool = Extract<TerminalTranscriptEntry, { kind: 'tool' }>
type ToolResult = Extract<TerminalTranscriptEntry, { kind: 'toolResult' }>
type ToolItem = Extract<ItemView, { kind: 'command' | 'fileChange' | 'other' }>

function toolTiming(tool: Tool, result: ToolResult | undefined): StepTiming {
  if (USER_PACED_TOOLS.has(tool.name)) return {}
  return {
    ...(tool.at !== undefined ? { startedAtMs: tool.at } : {}),
    ...(result?.at !== undefined ? { completedAtMs: result.at, includesApproval: true } : {}),
  }
}

function toolItem(tool: Tool, result: ToolResult | undefined, end?: TerminalTaskEnd): ToolItem {
  const status = result?.interrupted ? 'interrupted' : result?.failed ? 'failed' : result ? 'completed' : 'inProgress'
  if (tool.command !== undefined) {
    return {
      kind: 'command', id: tool.id, command: tool.command, cwd: tool.cwd, status,
      output: result?.text ?? '',
      // 后台命令的回执只说明已启动，退出码以结束通知为准。
      exitCode: result?.exitCode ?? end?.exitCode,
      ...(result?.backgroundTask ? { background: true } : {}),
      ...(result?.fileChanges ? { fileChanges: result.fileChanges } : {}),
      ...toolTiming(tool, result),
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
    toolDetails: { name: tool.name, result: result?.text ?? '', ...(tool.target ? { target: tool.target } : {}) },
    ...toolTiming(tool, result),
  }
}

/** 已加载记录中最近一次成功的 TodoWrite 清单，与主聊的任务清单面板一致。 */
export function terminalTranscriptPlan(entries: readonly TerminalTranscriptEntry[]): PlanView | undefined {
  const failed = new Set(entries.flatMap((entry) => entry.kind === 'toolResult' && (entry.failed || entry.interrupted) ? [entry.toolId] : []))
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!
    if (entry.kind === 'tool' && entry.todos && !failed.has(entry.toolId)) {
      return { turnId: entry.toolId, explanation: null, steps: entry.todos }
    }
  }
}

/**
 * 将按文件顺序拼接的分页映射到现有的聊天条目。
 * stopped 表示 Hook 已确认 CLI 停下：CLI 在工具运行途中退出时不会补写结果，续接后这些工具不会再更新，不能一直显示运行中。
 */
export function terminalTranscriptItems(entries: readonly TerminalTranscriptEntry[], subagents: readonly TerminalSubagent[] = [],
  taskEnds: readonly TerminalTaskEnd[] = [], stopped = false): ItemView[] {
  const ends = new Map(taskEnds.map((end) => [end.id, end]))
  const cards = terminalTaskCards(subagents)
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
        // 新一轮已经开始，上一轮没有结果的工具不会再有回执。
        if (!entry.steering) {
          for (const item of pending) item.status = 'interrupted'
          pending.length = 0
        }
        const mode = entry.steering ? { steering: entry.steering } : entry.sendMode === 'steer'
          ? { steering: 'nextTurn' as const } : entry.sendMode ? { sendMode: entry.sendMode } : {}
        const count = entry.imageCount ?? 0
        // CLI 会在粘贴的正文前后补空行。去掉首尾空行后，开头的引用才能与主聊一样显示为引用卡片。
        const body = withoutTerminalImageMarkers(entry.text, count).replace(/^(?:[^\S\r\n]*\r?\n)+/u, '').trimEnd()
        // 保留附图说明供两端 UserMessage 还原文件名、缩略图与行内预览入口。
        if (count && entry.images?.length === count) {
          items.push({ kind: 'user', id: entry.id, text: body, ...mode, images: entry.images,
            ...(entry.imageNames?.length === count ? { imageNames: entry.imageNames } : {}), sentAt: entry.sentAt })
          break
        }
        const text = count
          ? [stripUserAttachmentNotes(body), t('图片附件（{count}）', { count })].filter(Boolean).join('\n\n')
          : body
        if (text) items.push({ kind: 'user', id: entry.id, text, sentAt: entry.sentAt, ...mode })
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
          ? { kind: 'agent', id: entry.id, text: entry.text, streaming: false, completedAtMs: entry.completedAtMs, ...(entry.model ? { model: entry.model } : {}) }
          : { kind: 'reasoning', id: entry.id, summary: entry.text, streaming: false })
        break
      }
      case 'tool': {
        if (seenTools.has(entry.toolId)) break
        seenTools.add(entry.toolId)
        const result = results.get(entry.toolId)
        // 按真实工具回执显示已答问题，模型总结可能只复述格式，不能据此推断用户选择。
        if (entry.name === 'AskUserQuestion' && result?.answers?.length && !result.failed && !result.interrupted) {
          const answeredQuestions = result.answers.map((pair, index) => ({ ...pair, questionItemId: entry.toolId + ':' + index }))
          const text = result.answers.map(({ question, answer }) => question + '\n' + answer).join('\n\n')
          items.push({ kind: 'user', id: entry.id, text, answeredQuestions })
          break
        }
        const isAgent = entry.name === 'Agent' || entry.name === 'Task'
        const card = isAgent && cards.get(entry.toolId)
        if (card) {
          items.push({ id: entry.id, ...card })
          break
        }
        // 后台启动回执先于子会话文件写入，不能将回执当作子任务已完成。
        if (isAgent && result?.background && !result.failed && !result.interrupted) {
          items.push({
            kind: 'subagent', id: entry.id, title: t('委派给子代理'), toolCall: true,
            status: t('状态未知'), detail: t('子代理已派出，请在终端查看进度。'),
          })
          break
        }
        const item = toolItem(entry, result, result?.backgroundTask && ends.get(result.backgroundTask.id))
        items.push(item)
        if (item.status === 'inProgress') pending.push(item)
        break
      }
      case 'recap':
        items.push({ kind: 'notice', id: entry.id, text: t('回顾：{text}', { text: entry.text }), persistent: true, recap: true })
        break
      case 'modelSwitch':
      case 'effortSwitch':
        items.push({
          kind: 'notice', id: entry.id,
          text: entry.kind === 'modelSwitch' ? t('模型已切换为 {model}', { model: entry.model })
            : t('思考强度已切换为{effort}', { effort: effortLabel(entry.effort) }),
        })
        break
      case 'compaction':
        items.push({ kind: 'other', id: entry.id, type: 'contextCompaction', summary: t('上下文已压缩'), status: 'completed',
          ...(entry.tokens ? { compaction: entry.tokens } : {}) })
        break
      case 'interruption':
        for (const item of pending) item.status = 'interrupted'
        pending.length = 0
        items.push({ kind: 'notice', id: entry.id, text: t('本轮已中断'), tone: 'info', persistent: true })
        break
      case 'apiError':
        for (const item of pending) item.status = 'failed'
        pending.length = 0
        items.push({ kind: 'notice', id: entry.id, text: entry.text, tone: 'error', persistent: true })
        break
      case 'toolResult':
        break
    }
  }
  if (stopped) for (const item of pending) item.status = 'interrupted'
  return items
}
