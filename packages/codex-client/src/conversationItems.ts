import { isTerminalModelId } from '../../protocol/src/terminalChat'
import { t } from '../../protocol/src/i18n'
import { toolArguments, toolTarget } from '../../protocol/src/toolTarget'
import { parseQuestionTranslation } from '../../protocol/src/translation'
import type { UserInput } from './codex-types'
import { isCompactionItem, reportedCompaction } from './compaction'
import { displayOutgoingTranslation, formatAsyncQuestionReplies, parseAsyncQuestionReply, parseAsyncQuestions } from './asyncQuestions'
import {
  arrayOf, asRecord, commandText, idValue, optionalNumber, positive, safeStringify, scalarText, userMessageClientId,
} from './conversationPayload'
import type { ItemView, ThreadView } from './conversationState'
import { wholeFileDiff } from './fileDiff'
import { planExitText } from './planMode'
import { withStepTiming } from './stepTiming'
import { describeSubagentItem } from './subagents'
import { base64ImageUrl, resultImages } from './toolImages'
import { splitUserText, visibleUserMessageText } from './userText'

type FileChangeItem = Extract<ItemView, { kind: 'fileChange' }>
type FileChange = FileChangeItem['changes'][number]

export const SUMMARY_SEPARATOR = '\n\n'
export const PATCH_OUTPUT_PATH = '(patch output)'
export const PATCH_OUTPUT_KIND = 'output'

/** 把即将发送的 UserInput[] 转成一条本地占位气泡。 */
export function userItemFromInput(id: string, input: UserInput[]): Extract<ItemView, { kind: 'user' }> {
  const texts: string[] = []
  const images: string[] = []
  const files: Extract<UserInput, { type: 'mention' }>[] = []
  const skills: string[] = []
  for (const entry of input) {
    switch (entry.type) {
      case 'text':
        texts.push(entry.text)
        break
      case 'image':
        if ('url' in entry && entry.url) images.push(entry.url)
        break
      case 'localImage':
        images.push(entry.path)
        break
      case 'mention':
        files.push(entry)
        break
      case 'skill':
        skills.push(entry.name)
        break
      default:
        break
    }
  }
  const text = texts.join('\n')
  const replies = parseAsyncQuestionReply(text)
  const view: Extract<ItemView, { kind: 'user' }> = {
    kind: 'user',
    id,
    text: replies ? formatAsyncQuestionReplies(replies) : text,
    ...(replies ? { answeredQuestions: replies } : {}),
    pending: true,
  }
  if (images.length > 0) view.images = images
  if (files.length > 0) view.files = files.map(({ path }) => path)
  const extras = input.filter((entry) => entry.type !== 'text')
  if (extras.length > 0) view.inputExtras = extras
  if (skills.length > 0) view.skills = skills
  return view
}

/** 旧回显可能带附件说明，引导按内容匹配，普通消息保留按顺序替换的兼容行为。 */
function pendingUserIndex(items: ItemView[], echo: Extract<ItemView, { kind: 'user' }>): number {
  const indices = items.flatMap((item, index) =>
    item.kind === 'user' && item.pending === true && !item.sendError && !item.clientId ? [index] : [],
  )
  if (indices.length === 0) return -1
  const matched = indices.find((index) => {
    const item = items[index]
    if (item?.kind !== 'user') return false
    if (!item.pendingSteer) return item.text.length > 0 && echo.text.includes(item.text)
    const expected = splitUserText(item.text, item.skills)
    const received = splitUserText(echo.text, echo.skills)
    const files = [...new Set([...(item.files ?? []), ...expected.files])]
    const echoedFiles = [...new Set([...(echo.files ?? []), ...received.files])]
    return expected.text === received.text
      && files.length === echoedFiles.length && files.every((file, index) => file === echoedFiles[index])
      && (item.images?.length ?? 0) === (echo.images?.length ?? 0)
      && (item.images ?? []).every((image, index) => image === echo.images?.[index])
  })
  return matched ?? indices.find((index) => {
    const item = items[index]
    return item?.kind === 'user' && !item.pendingSteer
  }) ?? -1
}

export function replaceItem(
  items: ItemView[],
  id: string,
  create: () => ItemView,
  update: (item: ItemView) => ItemView,
): ItemView[] {
  const tail = items.length - 1
  const index = items[tail]?.id === id ? tail : items.findIndex((item) => item.id === id)
  const existing = index >= 0 ? items[index] : undefined
  let candidate = existing ? update(existing) : create()
  // Older daemons may echo the exact client ID without retaining the mode.
  if (existing?.kind === 'user' && candidate.kind === 'user' && !candidate.pending &&
      !candidate.steering && !candidate.sendMode && candidate.clientId === existing.id) {
    const mode = existing.pendingSteer ? 'steer' : existing.sendMode
    if (mode) candidate = { ...candidate, sendMode: mode }
  }
  // 旧版回显没有 clientId，只为首次出现的条目匹配本地占位。
  if (index < 0 && candidate.kind === 'user' && !candidate.clientId && !candidate.pending) {
    const pendingIndex = pendingUserIndex(items, candidate)
    if (pendingIndex >= 0) {
      const next = items.slice()
      const pending = next[pendingIndex]
      if (pending?.kind === 'user' && pending.pendingSteer) {
        next.splice(pendingIndex, 1)
        return [...next, { ...candidate, clientId: pending.id }]
      }
      next[pendingIndex] = candidate
      return next
    }
  }
  if (index < 0) return [...items, candidate]
  if (!existing || candidate === existing) return items
  const next = items.slice()
  // 轮次归属和位置以 Agent 消费输入时的事件为准。
  if (existing.kind === 'user' && candidate.kind === 'user' && !candidate.pending &&
    (existing.pendingSteer || (existing.sendError && candidate.steering))) {
    next.splice(index, 1)
    return [...next, candidate]
  }
  next[index] = candidate
  return next
}

/** userMessage.content 里的非文本项：图片、附加文件、技能。 */
function userExtras(value: unknown): { images?: string[]; files?: string[]; skills?: string[] } {
  const images: string[] = []
  const files: string[] = []
  const skills: string[] = []
  for (const entry of arrayOf(value)) {
    const record = asRecord(entry)
    if (!record) continue
    const type = scalarText(record.type)
    if (type === 'image') {
      const url = scalarText(record.url)
      if (url) images.push(url)
    } else if (type === 'localImage') {
      const path = scalarText(record.path)
      if (path) images.push(path)
    } else if (type === 'mention') {
      const path = scalarText(record.path)
      if (path) files.push(path)
    } else if (type === 'skill') {
      const name = scalarText(record.name)
      if (name) skills.push(name)
    }
  }
  return {
    ...(images.length ? { images } : {}),
    ...(files.length ? { files } : {}),
    ...(skills.length ? { skills } : {}),
  }
}

function reasoningText(value: unknown): string {
  const parts: string[] = []
  for (const entry of arrayOf(value)) {
    const text = scalarText(entry)
    if (text) parts.push(text)
  }
  return parts.join(SUMMARY_SEPARATOR)
}

function changeKind(value: unknown): string {
  const record = asRecord(value)
  if (record) return scalarText(record.type) || 'unknown'
  return scalarText(value) || 'unknown'
}

export function fileChanges(value: unknown): FileChange[] {
  return arrayOf(value).map((entry) => {
    const record = asRecord(entry)
    const change: FileChange = {
      path: scalarText(record?.path),
      kind: changeKind(record?.kind),
    }
    if (typeof record?.diff === 'string') change.diff = wholeFileDiff(change.kind, record.diff)
    if (record?.authoritativeDiff === true) change.authoritativeDiff = true
    return change
  })
}

/** 一条命令里每个动作都是读取、列目录或搜索时才算查阅，夹杂其他操作的仍按命令显示。 */
function commandExplore(value: unknown): Extract<ItemView, { kind: 'command' }>['explore'] {
  const actions = arrayOf(value).map(asRecord)
  if (!actions.length || !actions.every((action) => action?.type === 'read' || action?.type === 'search' || action?.type === 'listFiles')) return undefined
  const reads = actions.flatMap((action) => action?.type === 'read' ? [scalarText(action.path) || scalarText(action.name)] : [])
  return { reads, searches: actions.length - reads.length }
}

function isOutputMarker(change: FileChange): boolean {
  return change.kind === PATCH_OUTPUT_KIND && change.path === PATCH_OUTPUT_PATH
}

export function itemViewFromRaw(raw: unknown, index: number, streaming: boolean, timestamp?: number | null, completionTime?: number | null): ItemView {
  return withStepTiming(viewFromRaw(raw, index, streaming, timestamp, completionTime), asRecord(raw))
}

function viewFromRaw(raw: unknown, index: number, streaming: boolean, timestamp?: number | null, completionTime?: number | null): ItemView {
  const item = asRecord(raw)
  if (!item) return { kind: 'other', id: `unknown-${index}`, type: 'unknown', summary: '' }

  const type = scalarText(item.type) || 'unknown'
  const id = idValue(item.id) || `${type}-${index}`
  const status = scalarText(item.status) || (streaming ? 'inProgress' : 'completed')

  switch (type) {
    case 'userMessage': {
      const clientId = userMessageClientId(item)
      const wire = visibleUserMessageText(item.content) || scalarText(item.text)
      const tr = asRecord(item.qingcodeTranslation)
      const sent = scalarText(tr?.sent)
      const translated = tr && sent && wire.includes(sent) && typeof tr.original === 'string'
      const text = translated ? wire.replace(sent, () => scalarText(tr.original)) : wire
      const replies = parseAsyncQuestionReply(text)
      const inputExtras = arrayOf(item.content).filter((value) => {
        const type = asRecord(value)?.type
        return type === 'image' || type === 'localImage' || type === 'audio' || type === 'localAudio' || type === 'mention' || type === 'skill'
      }) as Exclude<UserInput, { type: 'text' }>[]
      const sentAt = optionalNumber(item.startedAtMs) ?? optionalNumber(item.completedAtMs) ?? timestamp
      const steering = item.steering === 'currentTurn' || item.steering === 'nextTurn' ? item.steering : undefined
      return {
        kind: 'user', id: clientId || id, text: replies ? formatAsyncQuestionReplies(replies) : text, ...userExtras(item.content),
        ...(replies ? { answeredQuestions: replies } : {}),
        ...(translated ? { translation: displayOutgoingTranslation({ text: wire, language: scalarText(tr.language), model: scalarText(tr.model) }) } : {}),
        ...(clientId ? { clientId } : {}),
        ...(steering ? { steering } : {}),
        ...(item.sendMode === 'insert' || item.sendMode === 'steer' ? { sendMode: item.sendMode } : {}),
        ...(inputExtras.length ? { inputExtras } : {}),
        ...(sentAt != null && sentAt > 0 ? { sentAt } : {}),
      }
    }
    case 'agentMessage': {
      const completedAtMs = positive(item.completedAtMs) ?? completionTime
      const questions = Array.isArray(item.questions) ? parseAsyncQuestions(id, item.questions) : []
      const questionTranslation = questions.length ? parseQuestionTranslation(item.qingcodeQuestionTranslation) : undefined
      const replyTranslation = scalarText(item.qingcodeReplyTranslation)
      return { kind: 'agent', id, text: scalarText(item.text), streaming: streaming && !completedAtMs,
        ...(item.phase === 'commentary' ? { commentary: true as const } : {}),
        ...(replyTranslation ? { replyTranslation } : {}),
        // 只接受本条回复的实际来源。历史记录不能用当前选中的模型补齐。
        ...(typeof item.model === 'string' && isTerminalModelId(item.model) ? { model: item.model } : {}),
        ...(questions.length ? { asyncQuestions: questions } : {}),
        ...(questionTranslation ? { questionTranslation } : {}),
        ...(completedAtMs ? { completedAtMs } : {}) }
    }
    case 'exitedReviewMode': {
      const completedAtMs = positive(item.completedAtMs) ?? completionTime
      return { kind: 'agent', id, text: scalarText(item.review), streaming, review: true,
        ...(completedAtMs ? { completedAtMs } : {}) }
    }
    case 'reasoning':
      return {
        kind: 'reasoning',
        id,
        summary: reasoningText(item.summary) || reasoningText(item.content),
        streaming,
      }
    case 'commandExecution': {
      const cwd = scalarText(item.cwd)
      const view: Extract<ItemView, { kind: 'command' }> = {
        kind: 'command',
        id,
        command: commandText(item.command),
        output: scalarText(item.aggregatedOutput) || scalarText(item.output),
        exitCode: optionalNumber(item.exitCode) ?? null,
        status,
      }
      if (cwd) view.cwd = cwd
      if (item.outputSnapshot === true) view.outputSnapshot = true
      if (item.background === true) view.background = true
      const explore = commandExplore(item.commandActions)
      if (explore) view.explore = explore
      return view
    }
    case 'fileChange':
      return { kind: 'fileChange', id, changes: fileChanges(item.changes), status }
    case 'piCustomMessage':
      return { kind: 'notice', id, text: scalarText(item.text), tone: 'info', persistent: true,
        images: arrayOf(item.images).filter((image): image is string => typeof image === 'string' &&
          /^data:image\/(png|jpeg|webp|gif);base64,/i.test(image)) }
    case 'backgroundTaskNotification':
      return {
        kind: 'backgroundTask', id,
        ...(typeof item.taskId === 'string' && item.taskId ? { taskId: item.taskId } : {}),
        ...(typeof item.runId === 'string' && item.runId ? { runId: item.runId } : {}),
        status: status === 'failed' || status === 'stopped' || status === 'event' || status === 'message' ? status : 'completed',
        summary: scalarText(item.summary), result: scalarText(item.result),
      }
    case 'contextCompaction': {
      const compaction = reportedCompaction(item)
      return {
        kind: 'other', id, type, status, ...(compaction ? { compaction } : {}),
        summary: status === 'failed' ? t('对话压缩失败') : status === 'interrupted' ? t('对话压缩已中断')
          : streaming ? t('正在压缩对话…') : t('上下文已压缩'),
      }
    }
    default: {
      const subagent = describeSubagentItem(item, id)
      if (subagent) return subagent
      const plan = planExitText(item)
      if (plan !== undefined) return { kind: 'other', id, type, summary: scalarText(item.tool), status, plan }
      if (type === 'dynamicToolCall' || type === 'mcpToolCall') {
        const server = scalarText(item.server)
        const tool = scalarText(item.tool)
        const content = arrayOf(item.contentItems ?? asRecord(item.result)?.content)
        const result = scalarText(asRecord(item.error)?.message) ||
          content
            .map((value) => scalarText(asRecord(value)?.text)).filter(Boolean).join('\n')
        const target = toolTarget(item.arguments)
        const args = toolArguments(item.arguments)
        return {
          kind: 'other', id, type, summary: tool, status: item.success === false ? 'failed' : status,
          toolDetails: { name: server && tool ? `${server} · ${tool}` : tool || type, result: result.slice(0, 20_000) +
            (result.length > 20_000 ? '\n…' : ''), ...(target ? { target } : {}), ...(args.length ? { args } : {}), ...resultImages(content) },
        }
      }
      const builtin = codexBuiltinDetails(type, item)
      if (builtin) {
        return { kind: 'other', id, type, summary: builtin.target ?? '', toolDetails: builtin,
          status: type !== 'imageGeneration' ? status : item.failure ? 'failed' : streaming ? 'inProgress' : 'completed' }
      }
      const summary =
        scalarText(item.text) ||
        scalarText(item.review) ||
        scalarText(item.prompt) ||
        scalarText(item.command) ||
        scalarText(item.tool) ||
        scalarText(item.name) ||
        safeStringify(item)
      return { kind: 'other', id, type, summary }
    }
  }
}

/** Codex 内置的网页搜索、看图和生成图片没有通用的工具字段，各自取操作对象和结果。 */
function codexBuiltinDetails(type: string, item: Record<string, unknown>): Extract<ItemView, { kind: 'other' }>['toolDetails'] {
  if (type === 'webSearch') {
    const action = asRecord(item.action)
    const queries = arrayOf(action?.queries).map(scalarText).filter(Boolean)
    const target = scalarText(action?.url) || scalarText(item.query) || scalarText(action?.query) || queries[0]
    const pattern = scalarText(action?.pattern)
    return { name: type, result: queries.length > 1 ? queries.join('\n') : '', ...(target ? { target } : {}),
      ...(pattern ? { args: [['pattern', pattern]] } : {}) }
  }
  if (type === 'imageView') {
    const path = scalarText(item.path)
    return { name: type, result: '', ...(path ? { target: path } : {}) }
  }
  if (type === 'imageGeneration') {
    const saved = scalarText(item.savedPath)
    const image = base64ImageUrl(scalarText(item.result))
    return { name: type, result: scalarText(asRecord(item.failure)?.message) || scalarText(item.revisedPrompt),
      ...(saved ? { target: saved } : {}), ...(image ? { images: [image] } : {}) }
  }
}

function longer(left: string, right: string): string {
  return right.length >= left.length ? right : left
}

function mergeFileChanges(existing: FileChange[], candidate: FileChange[]): FileChange[] {
  const outputMarkers = existing.filter(isOutputMarker)
  const merged = candidate.map((change) => {
    const previous = existing.find(
      (entry) => !isOutputMarker(entry) && entry.path === change.path && entry.kind === change.kind,
    )
    if (change.authoritativeDiff) return change
    if (previous?.authoritativeDiff) return previous
    if (!previous || typeof previous.diff !== 'string') return change
    const currentDiff = change.diff ?? ''
    const diff = longer(previous.diff, currentDiff)
    return diff === currentDiff ? change : { ...change, diff }
  })
  const markers = candidate.some(isOutputMarker) ? [] : outputMarkers
  return candidate.length > 0 ? [...merged, ...markers] : existing
}

export function mergeItemView(existing: ItemView, candidate: ItemView): ItemView {
  return existing.id === candidate.id ? withStepTiming(mergeViews(existing, candidate), existing) : candidate
}

function mergeViews(existing: ItemView, candidate: ItemView): ItemView {
  if (existing.kind === 'agent' && candidate.kind === 'agent') {
    return {
      ...existing,
      ...candidate,
      text: longer(existing.text, candidate.text),
      streaming: (candidate.completedAtMs ?? existing.completedAtMs) ? false : candidate.streaming,
    }
  }
  if (existing.kind === 'backgroundTask' && candidate.kind === 'backgroundTask') {
    return {
      ...candidate,
      ...(existing.taskId && !candidate.taskId ? { taskId: existing.taskId } : {}),
      ...(existing.runId && !candidate.runId ? { runId: existing.runId } : {}),
      summary: candidate.summary || existing.summary, result: candidate.result || existing.result,
    }
  }
  if (existing.kind === 'reasoning' && candidate.kind === 'reasoning') {
    return { ...candidate, summary: longer(existing.summary, candidate.summary) }
  }
  if (existing.kind === 'command' && candidate.kind === 'command') {
    const cwd = candidate.cwd ?? existing.cwd
    const merged: Extract<ItemView, { kind: 'command' }> = {
      ...candidate,
      command: candidate.command || existing.command,
      output: candidate.outputSnapshot ? candidate.output : existing.outputSnapshot ? existing.output
        : longer(existing.output, candidate.output),
      ...(existing.outputSnapshot || candidate.outputSnapshot ? { outputSnapshot: true } : {}),
      exitCode: candidate.exitCode ?? existing.exitCode,
      status: candidate.status || existing.status,
    }
    if (cwd) merged.cwd = cwd
    const explore = candidate.explore ?? existing.explore
    if (explore) merged.explore = explore
    return merged
  }
  if (existing.kind === 'fileChange' && candidate.kind === 'fileChange') {
    return {
      ...candidate,
      changes: mergeFileChanges(existing.changes, candidate.changes),
      status: candidate.status || existing.status,
    }
  }
  if (existing.kind === 'user' && candidate.kind === 'user') {
    if (candidate.pending) return existing
    if (existing.pending) return candidate
    if (candidate.translation) return { ...existing, ...candidate }
    if (existing.translation) return { ...existing, ...candidate, text: existing.text }
    return {
      ...existing,
      ...candidate,
      text: longer(existing.text, candidate.text),
    }
  }
  if (existing.kind === 'other' && candidate.kind === 'other') {
    // The label follows the status, so the longer text is not the more complete one.
    if (isCompactionItem(candidate)) {
      const compaction = candidate.compaction ?? existing.compaction
      return compaction ? { ...candidate, compaction } : candidate
    }
    const plan = candidate.plan || existing.plan
    const toolDetails = candidate.toolDetails && {
      ...existing.toolDetails,
      ...candidate.toolDetails,
      result: candidate.toolDetails.result || existing.toolDetails?.result || '',
    }
    return { ...candidate, summary: longer(existing.summary, candidate.summary),
      ...(plan !== undefined ? { plan } : {}), ...(toolDetails ? { toolDetails } : {}) }
  }
  return candidate
}

export function mergeSubagentHistory(
  history: readonly ItemView[],
  live: readonly ItemView[],
  beforeRead: readonly ItemView[],
): ItemView[] {
  const items = new Map(history.map((item) => [item.id, item]))
  const baseline = new Map(beforeRead.map((item) => [item.id, item]))
  for (const item of live) {
    const previous = items.get(item.id)
    if (!previous) items.set(item.id, item)
    else if (baseline.get(item.id) !== item) items.set(item.id, mergeItemView(previous, item))
  }
  return [...items.values()]
}

export function finalizeItems(thread: ThreadView): ThreadView {
  let items: ItemView[] | undefined
  for (let index = 0; index < thread.items.length; index++) {
    const item = thread.items[index]!
    if ((item.kind === 'agent' || item.kind === 'reasoning') && item.streaming) {
      items ??= thread.items.slice()
      items[index] = { ...item, streaming: false }
    }
  }
  return items ? { ...thread, items } : thread
}

function summaryParts(summary: string, index: number): string[] {
  const parts = summary.length > 0 ? summary.split(SUMMARY_SEPARATOR) : []
  while (parts.length <= index) parts.push('')
  return parts
}

export function appendSummaryText(summary: string, index: number, delta: string): string {
  const parts = summaryParts(summary, index)
  parts[index] = (parts[index] ?? '') + delta
  return parts.join(SUMMARY_SEPARATOR)
}

export function addSummaryPart(summary: string, index: number): string {
  return summaryParts(summary, index).join(SUMMARY_SEPARATOR)
}

export function appendFileChangeOutput(existing: ItemView, delta: string): ItemView {
  if (existing.kind !== 'fileChange') {
    return {
      kind: 'fileChange',
      id: existing.id,
      changes: [{ path: PATCH_OUTPUT_PATH, kind: PATCH_OUTPUT_KIND, diff: delta }],
      status: 'inProgress',
    }
  }
  const changes = existing.changes.slice()
  for (let index = changes.length - 1; index >= 0; index--) {
    const change = changes[index]
    if (change && !isOutputMarker(change)) {
      changes[index] = { ...change, diff: `${change.diff ?? ''}${delta}` }
      break
    }
  }
  const last = changes[changes.length - 1]
  if (last && isOutputMarker(last)) {
    changes[changes.length - 1] = { ...last, diff: `${last.diff ?? ''}${delta}` }
  } else {
    changes.push({ path: PATCH_OUTPUT_PATH, kind: PATCH_OUTPUT_KIND, diff: delta })
  }
  return { ...existing, changes }
}
