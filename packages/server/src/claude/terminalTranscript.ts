import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { AGENT_CAPABILITIES, isTerminalModelId, isTerminalModelLabel, isTerminalSkillName } from '@qn/protocol'
import { withoutAgentToolGuide, withoutProjectToolGuide } from '../../../protocol/src/projectBridge'
import { withoutTerminalImageMarkers, type TerminalTaskEnd, type TerminalTranscriptEntry, type TerminalTranscriptPage } from '../../../protocol/src/terminalTranscript'
import { unifiedDiff } from '../agentToolDiff'
import { imageDataUrl, isSupportedMediaType } from './userInput'
import { unwrapPasted } from './injected'
import { promptDigest, TERMINAL_TEXT_LIMIT } from './terminalPromptDigest'
import { isLocalSlashCommand, parseLocalCommand } from './localCommand'
import { ClaudeTranscriptPaths, isClaudeSessionId } from './transcriptPath'
import { defaultAutoCompactWindow, defaultModelWindow } from './contextWindows'
import { tokenBreakdown } from './tokenUsage'
import { readSubagents } from './terminalSubagentFiles'

const transcripts = new ClaudeTranscriptPaths()
const cursorKey = randomBytes(32)
const CHUNK_BYTES = 64 * 1024
const MAX_LINE_BYTES = 32 * 1024 * 1024
// 一个折叠的工作过程可能含有数百条工具记录。打开和翻阅历史时多读一些，给实时补读保留小页。
const HISTORY_PAGE = { entries: 400, bytes: 2 * 1024 * 1024, scanBytes: 16 * 1024 * 1024 }
const LIVE_PAGE = { entries: 100, bytes: 512 * 1024, scanBytes: 4 * 1024 * 1024 }
// 图片单独限额，给手机响应中的正文和子任务留出空间。超大的单条消息仍可按数量显示。
const PAGE_IMAGE_BYTES = 4 * 1024 * 1024
// 快速打开：首次打开或游标失效时只回最近一小页，先让对话出现，更早的记录由客户端随后在后台按常规页补齐。
const QUICK_PAGE = { entries: 80, bytes: 256 * 1024, scanBytes: 2 * 1024 * 1024, imageBytes: 1024 * 1024 }
/** 单独查找会话模型时最多向前读多少。 */
const MODEL_SCAN_BYTES = 16 * 1024 * 1024
/** 首次查找后台任务结束通知时回看的范围 */
const TASK_END_SCAN_BYTES = 2 * 1024 * 1024
const ANCHOR_BYTES = 4096
const DIFF_CHARS = 32_768
const MAX_COMMAND_FILES = 200

type Direction = 'before' | 'after'
type TranscriptLine = { start: number; end: number; text: string }
type Position = { offset: number; index?: number }
type Cursor = Position & { atEnd: boolean; fileSize: number }
type TranscriptBounds = Pick<Stats, 'size'>
export type TerminalForkTranscript = { sessionId: string; end: string }
type JsonRecord = Record<string, unknown>
type Tool = Extract<TerminalTranscriptEntry, { kind: 'tool' }>
type ToolResult = Extract<TerminalTranscriptEntry, { kind: 'toolResult' }>

const unavailable = (): TerminalTranscriptPage => ({ entries: [], unavailable: true })
const record = (value: unknown): JsonRecord | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : undefined
const string = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined
const identifier = (value: unknown): string | undefined => {
  const text = string(value)
  return text && text.length <= 256 ? text : undefined
}
const clip = (text: string, limit = TERMINAL_TEXT_LIMIT): string =>
  text.length > limit ? `${text.slice(0, limit - 1)}…` : text

/** 只接受解析器找到的官方布局，再核对目录、真实路径与即将打开的文件。 */
async function transcriptStat(config: string, file: string, sessionId: string): Promise<Stats | undefined> {
  const projects = path.join(config, 'projects')
  const project = path.dirname(file)
  if (path.dirname(project) !== projects || path.basename(file) !== `${sessionId}.jsonl`) return
  const [configInfo, projectsInfo, projectInfo, fileInfo, configReal, fileReal] = await Promise.all([
    lstat(config), lstat(projects), lstat(project), lstat(file), realpath(config), realpath(file),
  ])
  if (!configInfo.isDirectory() || !projectsInfo.isDirectory() || !projectInfo.isDirectory() ||
      !fileInfo.isFile() || fileInfo.nlink !== 1 ||
      path.relative(configReal, fileReal) !== path.relative(config, file)) return
  return fileInfo
}

/**
 * 大小写不敏感的文件系统上，CLI 按当前目录拼出的项目目录名可能与磁盘已有目录大小写不同（如 `D--code` 与 `d--code`）。
 * 统一成磁盘上的写法，后续的真实路径核对、游标和子任务目录才能对上。其余差异原样保留，由核对拒绝。
 */
async function diskCase(config: string, file: string): Promise<string> {
  const [configReal, fileReal] = await Promise.all([realpath(config), realpath(file)])
  const actual = path.relative(configReal, fileReal)
  return actual.toLowerCase() === path.relative(config, file).toLowerCase() ? path.join(config, actual) : file
}

function fileIdentity(file: string, stats: Stats): string {
  return JSON.stringify([file, stats.dev, stats.ino, stats.birthtimeMs])
}

async function readBytes(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await file.read(buffer, filled, length - filled, position + filled)
    if (!bytesRead) throw new Error('Transcript changed while reading')
    filled += bytesRead
  }
  return buffer
}

async function cursorAnchor(file: FileHandle, offset: number, size: number): Promise<string> {
  const span = Math.min(offset, ANCHOR_BYTES)
  const hash = createHash('sha256').update(await readBytes(file, offset - span, span))
  if (offset > ANCHOR_BYTES) hash.update(await readBytes(file, 0, ANCHOR_BYTES))
  if (size > offset) {
    const tail = Math.min(size - offset, ANCHOR_BYTES)
    hash.update(await readBytes(file, size - tail, tail))
  }
  return hash.digest('base64url')
}

function cursorSignature(identity: string, direction: Direction, payload: string): Buffer {
  return createHmac('sha256', cursorKey).update(JSON.stringify([identity, direction, payload])).digest()
}

async function writeCursor(
  file: FileHandle, identity: string, direction: Direction, position: Position, stats: TranscriptBounds, atEnd = false,
): Promise<string> {
  // 游标绑定文件、方向和边界内容，客户端只能回传完整的服务端游标。
  const { offset, index } = position
  const cursor = [offset, await cursorAnchor(file, offset, stats.size), stats.size, index ?? null, atEnd]
  const payload = Buffer.from(JSON.stringify(cursor)).toString('base64url')
  return `${payload}.${cursorSignature(identity, direction, payload).toString('base64url')}`
}

async function readCursor(
  file: FileHandle, identity: string, direction: Direction, token: unknown, stats: TranscriptBounds,
): Promise<Cursor | undefined> {
  if (typeof token !== 'string' || !/^[\w-]{1,256}\.[\w-]{43}$/.test(token)) return
  const [payload = '', signature = ''] = token.split('.')
  const actual = Buffer.from(signature)
  const expected = Buffer.from(cursorSignature(identity, direction, payload).toString('base64url'))
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return
  const [offset, anchor, size, index, atEnd] = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as
    [number, string, number, number | null, boolean]
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > stats.size) return
  // CLI 续接会话后首次提交会只更新修改时间而不改内容。是否仍是原文件由边界内容判断，不看修改时间，
  // 否则游标失效会整页重读，刚发出的消息也无法核对。
  if (stats.size < size) return
  if (anchor === await cursorAnchor(file, offset, size)) return { offset, index: index ?? undefined, atEnd, fileSize: size }
}

/** 按字节在换行处分段，超长记录只找边界；末尾半行保留给下次。 */
async function* transcriptLines(
  file: FileHandle, offset: number, size: number, backwards: boolean,
): AsyncGenerator<TranscriptLine> {
  const parts: Buffer[] = []
  let length = 0
  let boundary: number | undefined = backwards ? undefined : offset
  const append = (part: Buffer): void => {
    length += part.length
    if (part.length && length <= MAX_LINE_BYTES) parts.push(part)
  }
  const finish = (start: number, end: number): TranscriptLine => {
    const text = length <= MAX_LINE_BYTES ? Buffer.concat(backwards ? parts.reverse() : parts, length).toString('utf8') : ''
    parts.length = 0
    length = 0
    return { start, end, text }
  }

  if (backwards) {
    for (let end = offset; end > 0;) {
      const start = Math.max(0, end - CHUNK_BYTES)
      const chunk = await readBytes(file, start, end - start)
      let limit = chunk.length
      while (limit > 0) {
        const newline = chunk.lastIndexOf(10, limit - 1)
        if (boundary !== undefined) {
          append(chunk.subarray(newline + 1, limit))
          if (newline >= 0) yield finish(start + newline + 1, boundary)
        }
        if (newline >= 0) boundary = start + newline + 1
        limit = newline
      }
      end = start
    }
    if (boundary !== undefined) yield finish(0, boundary)
    return
  }

  let start = offset
  for (let position = offset; position < size;) {
    const chunk = await readBytes(file, position, Math.min(CHUNK_BYTES, size - position))
    for (let index = 0; index < chunk.length;) {
      const newline = chunk.indexOf(10, index)
      append(chunk.subarray(index, newline === -1 ? chunk.length : newline))
      if (newline === -1) break
      const end = position + newline + 1
      yield finish(start, end)
      start = end
      index = newline + 1
    }
    position += chunk.length
  }
}

const INJECTED_TAGS = /<(system-reminder|local-command-(?:caveat|stdout|stderr)|command-(?:name|message|args)|task-notification|user-prompt-submit-hook|available-deferred-tools|ide_opened_file|ide_selection)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi
const INTERRUPTED = /^\[Request interrupted by user(?: for tool use)?\]$/
const BASH_INPUT = /^\s*<bash-input>([\s\S]*)<\/bash-input>\s*$/
const BASH_OUTPUT = /^\s*<bash-std(?:out|err)>[\s\S]*<\/bash-std(?:out|err)>\s*$/

function visibleText(text: string): string {
  return withoutProjectToolGuide(withoutAgentToolGuide(text)).replace(INJECTED_TAGS, '')
}

function blocks(value: unknown): unknown[] {
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  return Array.isArray(value) ? value : []
}

function blockText(value: unknown): string {
  return clip(blocks(value).slice(0, 32).flatMap((block) => {
    const item = record(block)
    const text = item?.type === 'text' ? string(item.text) : undefined
    if (!text) return []
    const shell = BASH_INPUT.exec(text)?.[1]
    const visible = shell === undefined ? visibleText(text) : `!${shell}`
    return visible.trim() ? [clip(visible)] : []
  }).join('\n'))
}

function previewDiff(filePath: string, before: unknown, after: unknown): string | undefined {
  if (typeof before !== 'string' || typeof after !== 'string' ||
      before.length + after.length > DIFF_CHARS / 2) return
  const diff = unifiedDiff(filePath, before, after)
  if (diff.length <= DIFF_CHARS) return diff
}

function toolEntry(id: string, block: JsonRecord, row: JsonRecord): Tool | undefined {
  const toolId = identifier(block.id)
  const name = identifier(block.name)
  if (!toolId || !name) return
  const tool: Tool = { kind: 'tool', id, toolId, name }
  const input = record(block.input)
  if (name === 'Bash' || name === 'PowerShell') {
    tool.command = clip(string(input?.command) ?? name)
    if (typeof row.cwd === 'string') tool.cwd = clip(row.cwd, 4096)
    const description = string(input?.description)?.trim()
    if (description) tool.description = clip(description, 500)
  }
  if (name === 'Edit' || name === 'Write' || name === 'MultiEdit' || name === 'NotebookEdit') {
    const file = string(input?.file_path) ?? string(input?.notebook_path)
    if (file && file.length <= 4096) {
      const diff = name === 'Write' ? previewDiff(file, '', input?.content) : previewDiff(file, input?.old_string, input?.new_string)
      tool.change = { path: file, kind: name === 'Write' ? 'add' : 'update', ...(diff ? { diff } : {}) }
    }
  }
  // CLI 在同一批里写计划文件并请求批准时，ExitPlanMode 的参数为空，正文只在写文件的记录里。
  const plan = name === 'ExitPlanMode' ? string(input?.plan)
    : name === 'Write' && /[\\/]plans[\\/][^\\/]+\.md$/iu.test(string(input?.file_path) ?? '') ? string(input?.content) : undefined
  if (plan?.trim()) tool.plan = clip(plan.trim(), 20_000)
  if (name === 'TodoWrite' && Array.isArray(input?.todos)) {
    tool.todos = input.todos.slice(0, 100).flatMap((raw) => {
      const todo = record(raw)
      const step = string(todo?.content)?.trim()
      const status = todo?.status === 'completed' ? 'completed' as const : todo?.status === 'in_progress' ? 'inProgress' as const : 'pending' as const
      return step ? [{ step: clip(step, 500), status }] : []
    })
  }
  return tool
}

function structuredDiff(hunks: unknown, filePath: string): string | undefined {
  if (!Array.isArray(hunks) || !hunks.length || hunks.length > 40) return
  const diff = [`--- a/${filePath}`, `+++ b/${filePath}`]
  let length = diff.join('\n').length
  for (const value of hunks) {
    const hunk = record(value)
    if (!hunk) return
    const { oldStart, oldLines, newStart, newLines, lines } = hunk
    if (![oldStart, oldLines, newStart, newLines].every((n) =>
      typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) || !Array.isArray(lines)) return
    const header = `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`
    diff.push(header)
    length += header.length + 1
    for (const value of lines) {
      if (typeof value !== 'string') return
      const line = value.replace(/\r$/, '')
      if (!/^[ +\-\\]/.test(line) || /[\r\n]/.test(line)) return
      length += line.length + 1
      if (length > DIFF_CHARS) return
      diff.push(line)
    }
  }
  if (length <= DIFF_CHARS) return diff.join('\n')
}

function questionAnswers(details?: JsonRecord): ToolResult['answers'] {
  const answers = record(details?.answers)
  const questions = details?.questions
  if (!answers || !Array.isArray(questions) || !questions.length || questions.length > 16) return
  const pairs = []
  let remaining = TERMINAL_TEXT_LIMIT
  for (const item of questions) {
    const question = string(record(item)?.question)
    const answer = question && string(answers[question])
    if (!question?.trim() || !answer?.trim()) return
    remaining -= question.length + answer.length
    if (remaining < 0) return
    pairs.push({ question, answer })
  }
  return pairs
}

/** 命令改动的文件由 CLI 比对工作区得出，补丁可能只覆盖其中一部分。 */
function commandFileChanges(value: unknown): ToolResult['fileChanges'] {
  const summary = record(value)
  if (!summary) return
  const paths = (list: unknown): string[] => Array.isArray(list)
    ? list.filter((item): item is string => typeof item === 'string' && !!item && item.length <= 4096) : []
  const created = new Set(paths(summary.createdFiles))
  const deleted = new Set(paths(summary.deletedFiles))
  const hunks = new Map<string, unknown>()
  for (const item of Array.isArray(summary.files) ? summary.files : []) {
    const file = record(item)
    const name = string(file?.filePath)
    if (name && name.length <= 4096) hunks.set(name, file?.hunks)
    if (name && file?.deleted === true) deleted.add(name)
  }
  let remaining = DIFF_CHARS
  const changes = [...new Set([...hunks.keys(), ...paths(summary.changedFiles)])].slice(0, MAX_COMMAND_FILES).map((name) => {
    const diff = structuredDiff(hunks.get(name), name)
    const fits = diff !== undefined && diff.length <= remaining
    if (fits) remaining -= diff.length
    return { path: name, kind: deleted.has(name) ? 'delete' as const : created.has(name) ? 'add' as const : 'update' as const,
      ...(fits ? { diff, authoritativeDiff: true as const } : {}) }
  })
  return changes.length ? changes : undefined
}

const TASK_NOTIFICATION = /<task-notification>([\s\S]*?)<\/task-notification>/g

/** 通知先入队，再作为用户记录或附件写入，同一任务可能出现多次。监视器的逐条事件没有状态，不算结束。 */
function notifiedTaskEnds(text: unknown): TerminalTaskEnd[] {
  if (typeof text !== 'string' || !text.trimStart().startsWith('<task-notification>')) return []
  return [...text.matchAll(TASK_NOTIFICATION)].flatMap(([, body = '']) => {
    const id = identifier(/<task-id>([^<]+)<\/task-id>/.exec(body)?.[1])
    const status = /<status>([^<]+)<\/status>/.exec(body)?.[1]
    if (!id || !status) return []
    // 说明里带有命令描述，只认末尾由 CLI 写出的退出码。
    const summary = /<summary>([\s\S]*?)<\/summary>/.exec(body)?.[1]?.trim() ?? ''
    const code = /(?:\(exit code (-?\d+)\)|failed with exit code (-?\d+))$/.exec(summary)
    return [{ id, status: status === 'completed' || status === 'failed' ? status : 'stopped',
      ...(code ? { exitCode: Number(code[1] ?? code[2]) } : {}) }]
  })
}

/** 取出一行记录里的结束通知。TaskStop 停止的任务没有通知，只有工具回执。 */
function taskEnds(row: JsonRecord): TerminalTaskEnd[] {
  if (row.type === 'queue-operation') return row.operation === 'enqueue' ? notifiedTaskEnds(row.content) : []
  if (row.type === 'attachment') return notifiedTaskEnds(record(row.attachment)?.prompt)
  if (row.type !== 'user') return []
  const details = record(row.toolUseResult)
  const stopped = details?.task_type !== undefined && string(details.message)?.startsWith('Successfully stopped task')
    ? identifier(details.task_id) : undefined
  if (stopped) return [{ id: stopped, status: 'stopped' }]
  return blocks(record(row.message)?.content).flatMap((block) => {
    const item = record(block)
    return item?.type === 'text' ? notifiedTaskEnds(item.text) : []
  })
}

function toolResult(id: string, block: JsonRecord, details?: JsonRecord, timestamp?: unknown): ToolResult | undefined {
  const toolId = identifier(block.tool_use_id)
  if (!toolId) return
  const output = [string(details?.stdout), string(details?.stderr)]
    .flatMap((part) => {
      const visible = part ? visibleText(part) : ''
      return visible.trim() ? [clip(visible)] : []
    }).join('\n')
  const text = blockText(block.content)
  const result: ToolResult = { kind: 'toolResult', id, toolId, text: clip(output || text) }
  const answers = questionAnswers(details)
  if (answers) result.answers = answers
  if (details?.status === 'async_launched') result.background = true
  const exitCode = details?.exitCode ?? /^Exit code (-?\d+)\b/.exec(text)?.[1]
  if ((typeof exitCode === 'number' || (typeof exitCode === 'string' && /^-?\d+$/.test(exitCode))) &&
      Number.isSafeInteger(Number(exitCode))) {
    result.exitCode = Number(exitCode)
  }
  if (block.is_error === true || (result.exitCode !== undefined && result.exitCode !== 0)) result.failed = true
  if (details?.interrupted === true || /^\[Tool call interrupted\]$/.test(text.trim())) result.interrupted = true
  // CLI 只为失败命令写退出码。转入后台、退出码另有含义或被管道掩盖的失败都不能当成通过。
  if (result.exitCode === undefined && !result.failed && !result.interrupted && typeof details?.stdout === 'string' &&
      !details.backgroundTaskId && !details.returnCodeInterpretation && !details.hiddenRunFailure) {
    result.exitCode = 0
  }
  const taskId = identifier(details?.backgroundTaskId)
  if (taskId) {
    const startedAt = Date.parse(string(timestamp) ?? '')
    result.backgroundTask = { id: taskId, ...(Number.isFinite(startedAt) ? { startedAt } : {}) }
  }
  const fileChanges = commandFileChanges(details?.bashEditDiff)
  if (fileChanges) result.fileChanges = fileChanges
  const file = string(details?.filePath)
  if (file && file.length <= 4096) {
    const kind = details?.type
    const diff = structuredDiff(details?.structuredPatch, file)
    if (diff || kind === 'create' || kind === 'update') {
      result.change = { path: file, kind: kind === 'create' ? 'add' : 'update', ...(diff ? { diff, authoritativeDiff: true } : {}) }
    }
  }
  return result
}

type TranscriptPage = TerminalTranscriptPage & {
  reportedModel?: { id: string; at: number }
  reportedFastMode?: { enabled: boolean; at: number }
  reportedEffort?: { level: string; at: number }
}

/** 只接收会话内的位图，不按记录提供的路径或 URL 读取。整组可用才返回，避免文件名错位。 */
function embeddedImages(blocks: JsonRecord[]): string[] | undefined {
  if (!blocks.length || blocks.length > 20) return
  const images: string[] = []
  let remaining = PAGE_IMAGE_BYTES
  for (const block of blocks) {
    const source = record(block.source)
    const mime = string(source?.media_type)?.toLowerCase()
    const data = string(source?.data)
    if (source?.type !== 'base64' || !mime || !isSupportedMediaType(mime) ||
        !data || data.length > remaining || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)) return
    const url = imageDataUrl(mime, data)
    remaining -= url.length
    if (remaining < 0) return
    images.push(url)
  }
  return images
}

/** 按最近一次请求估算占用。同一请求的多个内容块可能重复上报用量，不能相加。 */
function contextReading(row: JsonRecord): TerminalTranscriptPage['tokenUsage'] {
  if (row.agentId || row.parent_tool_use_id) return
  if (row.isCompactSummary === true || (row.type === 'system' && row.subtype === 'compact_boundary')) return null
  if (row.type !== 'assistant' || row.isMeta || row.isSynthetic) return
  const message = record(row.message)
  const model = string(message?.model)
  const usage = record(message?.usage)
  if (!usage || model === '<synthetic>') return
  for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
    const count = usage[key]
    if (count !== undefined && (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)) return
  }
  const last = tokenBreakdown(usage)
  if (!Number.isSafeInteger(last.totalTokens) || last.totalTokens <= 0) return
  const modelContextWindow = defaultModelWindow(model, last.totalTokens)
  const autoCompactWindow = defaultAutoCompactWindow(model, modelContextWindow, last.totalTokens)
  return { last, modelContextWindow, ...(autoCompactWindow ? { autoCompactWindow } : {}), estimated: true }
}

/** 图片与来源记录之间只夹着 CLI 写入的附件行。 */
const IMAGE_SOURCE_LINES = 24

/** CLI 把多图消息的图片路径写在其后的一条说明记录里。只取文件名供界面还原正文引用，不按路径读取。 */
async function imageSourceNames(file: FileHandle, line: TranscriptLine, size: number, count: number): Promise<string[] | undefined> {
  let prompt: unknown
  try { prompt = record(JSON.parse(line.text))?.promptId } catch { return }
  if (typeof prompt !== 'string') return
  let remaining = IMAGE_SOURCE_LINES
  for await (const next of transcriptLines(file, line.end, size, false)) {
    if (remaining-- <= 0) return
    if (!next.text.includes('[Image: source: ')) continue
    let row: JsonRecord | undefined
    try { row = record(JSON.parse(next.text)) } catch { continue }
    if (row?.type !== 'user' || row.isMeta !== true || row.promptId !== prompt) continue
    const text = blocks(record(row.message)?.content).map((block) => string(record(block)?.text) ?? '').join('\n')
    // 图片被缩小时，CLI 在路径后附上原尺寸和坐标换算说明。
    const names = Array.from(text.matchAll(/^\[Image: source: (.+?)(?:, original \d+x\d+, displayed at .*)?\]$/gmu), (match) => match[1]!.split(/[\\/]/u).at(-1)!)
    return names.length === count && names.every((name) => name && name.length <= 255) ? names : undefined
  }
}

function lineEntries(line: TranscriptLine, sessionId: string, page: TranscriptPage, backwards: boolean, includeImages: boolean): TerminalTranscriptEntry[] {
  if (!line.text) return []
  let row: JsonRecord | undefined
  try { row = record(JSON.parse(line.text)) } catch { return [] }
  if (!row || row.isSidechain === true ||
      (row.sessionId !== undefined && string(row.sessionId)?.toLowerCase() !== sessionId.toLowerCase())) return []
  const ends = line.text.includes('task') ? taskEnds(row) : []
  if (ends.length) (page.taskEnds ??= []).push(...ends)
  // 运行中提交的正文会先进入 CLI 队列，此时尚无 UserPromptSubmit。历史页和子任务不参与核对。
  if (row.type === 'queue-operation') {
    const own = !backwards && !!row.sessionId && !row.agentId && !row.isMeta && !row.isSynthetic
    // 停止或在终端取回时，CLI 把未处理的输入整体退回输入框，之后不会再有对应的用户记录。
    if (own && row.operation === 'popAll') page.queuePopped = 'all'
    if (own && row.operation === 'enqueue') {
      if (page.queuePopped) page.queuePopped = 'earlier'
      const first = page.enqueueDigest === undefined && typeof row.content === 'string'
      page.enqueueDigest = first ? promptDigest(unwrapPasted(row.content as string)) : null
      // 带图引导先逐张粘贴图片，CLI 把每张换成 `[Image #N]` 占位。序号随会话递增，只按开头的占位个数和其后的正文核对。
      const leading = first ? /^(?:\s*\[Image #\d+\])+/u.exec(row.content as string)?.[0] : undefined
      if (leading) {
        const rest = unwrapPasted((row.content as string).slice(leading.length))
        page.enqueueImages = leading.match(/\[Image #\d+\]/gu)!.length
        page.enqueueTextDigest = rest.trim() ? promptDigest(rest) : null
      } else {
        delete page.enqueueImages
        delete page.enqueueTextDigest
      }
    }
    return []
  }
  // 逆读快照时遇到压缩边界就停止查找，正读增量时以后出现的读数为准。
  if (AGENT_CAPABILITIES.claude.terminalChatUsage && (!backwards || page.tokenUsage === undefined)) {
    const reading = contextReading(row)
    if (reading !== undefined) page.tokenUsage = reading
  }
  const id = identifier(row.uuid) ?? `offset:${line.start}`
  if (row.type === 'system' && row.subtype === 'compact_boundary') return [{ id, kind: 'compaction' }]
  if (row.type === 'attachment' && row.sessionId && !row.agentId && !row.isMeta && !row.isSynthetic) {
    const attachment = record(row.attachment)
    // CLI 消费本轮引导时用附件保存原文。只采纳明确来自人的正文，不使用模型收到的 rendered 提示。
    if (attachment?.type === 'queued_command' && attachment.commandMode === 'prompt' && attachment.humanTurn === true &&
        record(attachment.origin)?.kind === 'human') {
      // 带图时 prompt 是内容块数组，与普通用户记录的正文、图片格式相同。
      const prompt = typeof attachment.prompt === 'string' ? [{ type: 'text', text: attachment.prompt }]
        : blocks(attachment.prompt).map(record).filter((block): block is JsonRecord => block !== undefined)
      const text = prompt.flatMap((block) => block.type === 'text' && typeof block.text === 'string'
        ? [unwrapPasted(visibleText(block.text))] : []).filter((part) => part.trim()).join('\n')
      const imageBlocks = prompt.filter((block) => block.type === 'image')
      const images = includeImages ? embeddedImages(imageBlocks) : undefined
      const sentAt = Date.parse(string(attachment.timestamp) ?? string(row.timestamp) ?? '')
      if (text.trim() || imageBlocks.length) return [{ id: identifier(attachment.source_uuid) ?? id, kind: 'user', text: clip(text),
        promptSource: 'queued', steering: 'currentTurn', ...(Number.isFinite(sentAt) ? { sentAt } : {}),
        ...(imageBlocks.length ? { imageCount: imageBlocks.length } : {}), ...(images ? { images } : {}),
        ...(text.length > TERMINAL_TEXT_LIMIT
          ? { bodyDigest: promptDigest(withoutTerminalImageMarkers(text, imageBlocks.length)) } : {}) }]
    }
    return []
  }
  const message = record(row.message)
  const content = blocks(message?.content).map(record).filter((block): block is JsonRecord => block !== undefined)
  // 只读主会话的设置回报，逆向读快照时先遇到的才是最新值。命令请求本身不代表切换成功。
  if (row.isMeta !== true && row.isSynthetic !== true) {
    let model = row.type === 'assistant' ? string(message?.model) : undefined
    const output = row.type === 'user' && content.length === 1 && content[0]?.type === 'text'
      ? string(content[0].text) : undefined
    if (output?.startsWith('<local-command-stdout>') && output.length <= 1024) {
      const command = parseLocalCommand(output)
      if (command?.kind === 'output') {
        // 2.1.341 在本地命令回执中用反引号包裹真实 ID，可能附带保存范围。
        const first = command.text.split('\n', 1)[0]!.trim()
        const speed = /^Fast mode (ON|OFF)\b/u.exec(first)?.[1]
        if (speed && (!backwards || !page.reportedFastMode)) {
          page.reportedFastMode = { enabled: speed === 'ON', at: Date.parse(string(row.timestamp) ?? '') || 0 }
        }
        const level = /^Set effort level to (low|medium|high|xhigh|max)(?: \([^()]{1,160}\))?(?:$|:)/u.exec(first)?.[1]
        // `/effort status` 只报告当前档位，记下读数，不生成切换提示。自动档只采用括号里的实际档位。
        const current = level ?? /^(?:Current effort level|Effort level): (low|medium|high|xhigh|max)(?: \(.+\))?$/u.exec(first)?.[1] ??
          /^Effort level: auto \(currently (low|medium|high|xhigh|max)\)$/u.exec(first)?.[1]
        if (current && (!backwards || !page.reportedEffort)) {
          page.reportedEffort = { level: current, at: Date.parse(string(row.timestamp) ?? '') || 0 }
        }
        if (level) return [{ id, kind: 'effortSwitch', effort: level }]
        model = /^Set model to (`?)([^`]+?)\1(?: and saved as your default for new sessions)?$/u.exec(first)?.[2]
      }
    }
    if (model && isTerminalModelLabel(model)) {
      if (!backwards || !page.reportedModel) page.reportedModel = { id: model, at: Date.parse(string(row.timestamp) ?? '') || 0 }
      // 每条本地命令回执按原位置显示。普通回复携带的模型只更新状态，不生成切换提示。
      if (row.type === 'user') return [{ id, kind: 'modelSwitch', model }]
    }
  }
  // 终端里用 `!` 直接执行的命令，输出也以用户记录保存。与 SDK 历史一致，按回复显示，不能把标签原样当成提问。
  const shellOutput = row.type === 'user' && content.length === 1 ? string(content[0]?.text) : undefined
  if (shellOutput && BASH_OUTPUT.test(shellOutput)) {
    const output = row.isMeta === true || row.isSynthetic === true ? undefined : parseLocalCommand(shellOutput)
    const completedAtMs = Date.parse(string(row.timestamp) ?? '')
    return output?.kind === 'output' ? [{ id, kind: 'assistant', text: clip(output.text),
      ...(Number.isFinite(completedAtMs) ? { completedAtMs } : {}) }] : []
  }
  if (row.type === 'user') {
    const entries: TerminalTranscriptEntry[] = []
    const resultBlocks = content.filter((block) => block.type === 'tool_result')
    for (const [index, block] of resultBlocks.entries()) {
      const result = toolResult(`${id}:result:${index}`, block, resultBlocks.length === 1 ? record(row.toolUseResult) : undefined, row.timestamp)
      if (result) entries.push(result)
    }
    const interruptedMessage = identifier(row.interruptedMessageId)
    const interrupted = interruptedMessage || content.some((block) =>
      block.type === 'text' && INTERRUPTED.test(string(block.text)?.trim() ?? ''))
    if (interrupted) entries.push({ id: interruptedMessage ? `interrupt:${interruptedMessage}` : id, kind: 'interruption' })
    const origin = record(row.origin)
    if (interrupted || row.isMeta === true || row.isSynthetic === true || row.isCompactSummary === true ||
        origin?.kind === 'task-notification' || (origin?.kind === 'peer' && origin.handback === true)) return entries
    // 先解开 CLI 的粘贴标签再裁剪，否则闭标签可能丢失，无法核对长输入。
    const userText = content.flatMap((block) => {
      if (block.type !== 'text' || typeof block.text !== 'string') return []
      // 技能调用以 command-* 保存，展开后的提示是另一条 isMeta 记录，不作为用户正文展示。
      if (block.text.trimStart().startsWith('<command-')) {
        const command = parseLocalCommand(block.text)
        // CLI 写本地命令时以 command-name 开头，技能和自定义命令以 command-message 开头。
        // 据此略过名单之外的新本地命令，用户在终端执行后聊天里不会多出一条没有回复的提问。
        const local = block.text.trimStart().startsWith('<command-name>') && origin?.kind !== 'human'
        if (command?.kind === 'command' && command.text.startsWith('/') && !local && !isLocalSlashCommand(command.text) &&
          isTerminalSkillName(command.text.slice(1).split(/\s/u, 1)[0]!)) return [command.text]
      }
      const shell = BASH_INPUT.exec(block.text)?.[1]
      const body = shell === undefined ? unwrapPasted(visibleText(block.text)) : `!${shell}`
      return body.trim() ? [body] : []
    }).join('\n')
    const imageBlocks = content.filter((block) => block.type === 'image')
    const imageCount = imageBlocks.length
    const images = includeImages ? embeddedImages(imageBlocks) : undefined
    const sentAt = Date.parse(string(row.timestamp) ?? '')
    if (userText.trim() || imageCount) {
      const bodyDigest = userText.length > TERMINAL_TEXT_LIMIT
        ? promptDigest(withoutTerminalImageMarkers(userText, imageCount)) : undefined
      const source = row.promptSource
      entries.push({ id, kind: 'user', text: clip(userText), ...(bodyDigest ? { bodyDigest } : {}), ...(imageCount ? { imageCount } : {}),
        ...(source === 'queued' || source === 'typed' ? { promptSource: source } : {}),
        ...(images ? { images } : {}), ...(Number.isFinite(sentAt) ? { sentAt } : {}) })
    }
    return entries
  }
  if (row.type === 'assistant' && message?.model === '<synthetic>' && row.isMeta !== true) {
    // API 失败只以合成回复记录，正文多以 API Error 开头。额度用尽、登录失效等另有文案，以 CLI 的错误标记为准。
    const text = content.map((block) => block.type === 'text' ? string(block.text) ?? '' : '').join('').trim()
    return text && (row.isApiErrorMessage === true || text.startsWith('API Error')) ? [{ id, kind: 'apiError', text: clip(text, 2000) }] : []
  }
  if (row.type !== 'assistant' || row.isMeta === true || row.isSynthetic === true || message?.model === '<synthetic>') return []
  const messageId = identifier(message?.id)
  const model = string(message?.model)
  const completedAtMs = Date.parse(string(row.timestamp) ?? '')
  return content.flatMap((block, index): TerminalTranscriptEntry[] => {
    const blockId = `${id}:block:${index}`
    if (block.type === 'tool_use') {
      const tool = toolEntry(blockId, block, row)
      return tool ? [tool] : []
    }
    const text = block.type === 'thinking' ? string(block.thinking) : block.type === 'text' ? string(block.text) : undefined
    const visible = text ? clip(visibleText(text)) : ''
    if (!visible.trim()) return []
    return [{ id: blockId, kind: block.type === 'thinking' ? 'thinking' : 'assistant', text: visible,
      ...(block.type === 'text' && model && isTerminalModelId(model) ? { model } : {}),
      ...(block.type === 'text' && Number.isFinite(completedAtMs) ? { completedAtMs } : {}),
      ...(messageId ? { messageId } : {}) }]
  })
}

/** 主会话中由用户发出的提问或命令，不含工具结果、注入内容、压缩摘要和中断标记。 */
function isPromptRow(row: JsonRecord): boolean {
  if (row.type !== 'user' || row.isMeta === true || row.isSynthetic === true || row.isCompactSummary === true) return false
  const origin = record(row.origin)
  if (origin && origin.kind !== 'human') return false
  const content = blocks(record(row.message)?.content).map(record)
  return !content.some((block) => block?.type === 'tool_result' ||
    (block?.type === 'text' && INTERRUPTED.test(string(block.text)?.trim() ?? '')))
}

function mainRow(text: string, sessionId: string): JsonRecord | undefined {
  try {
    const row = record(JSON.parse(text))
    return row && row.isSidechain !== true && typeof row.uuid === 'string' &&
      (row.sessionId === undefined || string(row.sessionId)?.toLowerCase() === sessionId.toLowerCase()) ? row : undefined
  } catch { return undefined }
}

/**
 * CLI 回退（/rewind、双击 Esc）或刚发出就撤回重发时不删除旧记录，只让新提问的 parentUuid 指回更早的一行。
 * 正常情况下父行紧挨在前；先遇到另一条提问才遇到父行，说明两者之间的内容已不在当前对话里。
 * 返回父行末尾的位置（回到开头时为 0），找不到父行时不猜测。
 */
async function rewindTarget(file: FileHandle, line: TranscriptLine, sessionId: string): Promise<number | undefined> {
  if (!line.text.includes('"user"') || !line.text.includes('"parentUuid"')) return
  const row = mainRow(line.text, sessionId)
  if (!row || !isPromptRow(row) || (row.parentUuid !== null && typeof row.parentUuid !== 'string')) return
  const parent = row.parentUuid
  let replaced = false
  for await (const previous of transcriptLines(file, line.start, line.start, true)) {
    // 确认有提问被替换后只需找到父行，不必逐行解析。
    if (replaced && (parent === null || !previous.text.includes(parent))) continue
    const earlier = mainRow(previous.text, sessionId)
    if (!earlier) continue
    if (earlier.uuid === parent) return replaced ? previous.end : undefined
    replaced ||= isPromptRow(earlier)
  }
  return replaced && parent === null ? 0 : undefined
}

/** 被替换部分的首条可见记录。客户端据此撤下已加载的旧内容。 */
async function firstEntryId(file: FileHandle, offset: number, size: number, sessionId: string): Promise<string | undefined> {
  for await (const line of transcriptLines(file, offset, size, false)) {
    const entry = lineEntries(line, sessionId, { entries: [] }, false, false)[0]
    if (entry) return entry.id
  }
}

async function readPage(
  file: FileHandle, identity: string, sessionId: string, stats: TranscriptBounds, includeImages: boolean, direction?: Direction, cursor?: Cursor,
  quick = false,
): Promise<TranscriptPage> {
  const page: TranscriptPage = { entries: [] }
  const backwards = direction !== 'after'
  const limit = !direction && quick ? QUICK_PAGE : backwards ? HISTORY_PAGE : LIVE_PAGE
  const imageLimit = !direction && quick ? QUICK_PAGE.imageBytes : PAGE_IMAGE_BYTES
  const rows: TerminalTranscriptEntry[][] = []
  let count = 0
  let bytes = 0
  let imageBytes = 0
  const start = cursor?.offset ?? stats.size
  let oldest: Position = { offset: start }
  let newest: Position = { offset: backwards ? 0 : start }
  let atEnd = true
  let index = cursor?.index
  const starts: number[] = []
  // 逆读时跳过的已回退内容不计入扫描上限。
  let skipped = 0
  let rewound: number | undefined
  let position: number | undefined = start
  while (position !== undefined) {
    const from: number = position
    position = undefined
    for await (const line of transcriptLines(file, from, stats.size, backwards)) {
      const entries = lineEntries(line, sessionId, page, backwards, includeImages)
      for (const entry of entries) {
        if (entry.kind !== 'user' || entry.steering || !entry.images || entry.images.length < 2) continue
        const imageNames = await imageSourceNames(file, line, stats.size, entry.images.length)
        if (imageNames) entry.imageNames = imageNames
      }
      const row: TerminalTranscriptEntry[] = []
      // 一行可能包含多个内容块。到达分页上限时保留行内位置。
      const first = backwards ? 0 : index ?? 0
      const last = backwards ? index ?? entries.length : entries.length
      let next = backwards ? last : first
      index = undefined
      while (backwards ? next > first : next < last) {
        const entry = entries[backwards ? next - 1 : next]!
        const images = entry.kind === 'user' ? entry.images : undefined
        const payload = images?.reduce((sum, url) => sum + url.length, 0) ?? 0
        const size = Buffer.byteLength(JSON.stringify(images ? { ...entry, images: undefined } : entry)) + 1
        // 每页至少带一条，单条超过快速页的限额时也能前进。
        if (count === limit.entries || (count > 0 && (bytes + size > limit.bytes || imageBytes + payload > imageLimit))) break
        imageBytes += payload
        row.push(entry)
        count++
        bytes += size
        next += backwards ? -1 : 1
      }
      const target = next === (backwards ? first : last) ? await rewindTarget(file, line, sessionId) : undefined
      if (target !== undefined && !backwards) {
        // 本页已收集的旧分支直接丢弃，更早的由客户端按首条记录撤下。
        while (starts.length && starts.at(-1)! >= target) {
          starts.pop()
          rows.pop()
        }
        if (target < start) rewound = Math.min(rewound ?? target, target)
      }
      if (row.length) {
        rows.push(backwards ? row.reverse() : row)
        starts.push(line.start)
      }
      if (backwards) {
        oldest = next === first ? { offset: line.start } : { offset: line.end, index: next }
        if (line.end > newest.offset) newest = { offset: line.end }
        if (target !== undefined) {
          skipped += line.start - target
          oldest = { offset: target }
        }
      } else {
        newest = next === last ? { offset: line.end } : { offset: line.start, ...(next > 0 ? { index: next } : {}) }
      }
      if (next !== (backwards ? first : last) || count === limit.entries ||
          (backwards ? start - oldest.offset - skipped : newest.offset - start) >= limit.scanBytes) {
        atEnd = backwards || newest.offset === stats.size
        break
      }
      if (backwards && target !== undefined) {
        position = target
        break
      }
    }
  }
  if (rewound !== undefined) page.rewindFrom = await firstEntryId(file, rewound, start, sessionId)
  page.entries = (backwards ? rows.reverse() : rows).flat()
  if (direction === 'before') {
    delete page.tokenUsage
    delete page.reportedModel
    delete page.reportedEffort
    delete page.reportedFastMode
  }
  if (backwards && newest.offset > 0 && oldest.offset > 0) page.before = await writeCursor(file, identity, 'before', oldest, stats)
  if (direction !== 'before') {
    page.after = await writeCursor(file, identity, 'after', newest, stats, atEnd)
    if (newest.offset !== stats.size) page.incompleteTail = true
  }
  return page
}

async function withTranscript<T>(
  sessionId: string, configDir: string | undefined,
  read: (handle: FileHandle, stats: Stats, identity: string, config: string, file: string) => Promise<T>,
  observed?: string,
): Promise<T | undefined> {
  if (typeof sessionId !== 'string' || sessionId.length !== 36 || !isClaudeSessionId(sessionId)) return
  const config = path.resolve(configDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), '.claude'))
  // Hook 上报的路径只取项目目录名，在本配置目录下重组后再核对；文件不存在时按官方布局查找。
  // `/cd` 后同一会话可能在两个项目目录里都有文件，此时只有上报路径能确定当前写的是哪一个。
  const hinted = observed && path.basename(observed).toLowerCase() === `${sessionId.toLowerCase()}.jsonl`
    ? path.join(config, 'projects', path.basename(path.dirname(observed)), `${sessionId}.jsonl`) : undefined
  const resolved = await transcripts.resolve(sessionId, config, hinted)
  if (!resolved) return
  try {
    const file = await diskCase(config, resolved)
    const expected = await transcriptStat(config, file, sessionId)
    if (!expected) return
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stats = await handle.stat()
      const identity = fileIdentity(file, stats)
      if (!stats.isFile() || identity !== fileIdentity(file, expected) || !Number.isSafeInteger(stats.size)) return
      const result = await read(handle, stats, identity, config, file)
      const current = await transcriptStat(config, file, sessionId)
      if (!current || fileIdentity(file, current) !== identity || current.size < stats.size ||
          (current.size === stats.size && current.mtimeMs !== stats.mtimeMs)) return
      return result
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
}

/** 在启动 CLI 前记录来源的文件边界，分支只展示当时已经保存的完整行。 */
export function captureTerminalForkTranscript(sessionId: string, configDir?: string): Promise<TerminalForkTranscript | undefined> {
  return withTranscript(sessionId, configDir, async (handle, stats, identity) => stats.size > 0
    ? { sessionId, end: await writeCursor(handle, identity, 'after', { offset: stats.size }, stats, true) }
    : undefined)
}

/**
 * 查找主会话最近一次上报的模型。首屏只有用户消息或工具结果，或增量起点已越过最后一条回复时，分页读数里没有模型。
 * 没有上报过返回 null，文件暂时读不到返回 undefined，可稍后再查。
 */
export function readTerminalModel(sessionId: string, configDir?: string, observed?: string): Promise<{ id: string; at: number } | null | undefined> {
  return withTranscript(sessionId, configDir, async (handle, stats) => {
    for await (const line of transcriptLines(handle, stats.size, stats.size, true)) {
      // 先按文本筛掉无关行，避免逐行解析大段工具输出。
      if (line.text.includes('"model"') || line.text.includes('Set model to')) {
        const page: TranscriptPage = { entries: [] }
        lineEntries(line, sessionId, page, true, false)
        if (page.reportedModel) return page.reportedModel
      }
      if (stats.size - line.start >= MODEL_SCAN_BYTES) break
    }
    return null
  }, observed)
}

/** 已读到的位置，绑定文件身份；文件被替换或会话换了项目目录后从末尾重新找。 */
export type TerminalTaskEndCursor = { identity: string; end: number }

/**
 * 读取会话文件末尾新增的后台任务结束通知，供终端在没有 Hook 时更新状态。
 * 首次只回看末尾一段：任务 id 不重复，多读到旧通知也没有影响。文件暂时读不到返回 undefined。
 */
export function readTerminalTaskEnds(sessionId: string, configDir?: string, observed?: string, cursor?: TerminalTaskEndCursor):
Promise<{ ended: Set<string>; cursor: TerminalTaskEndCursor } | undefined> {
  return withTranscript(sessionId, configDir, async (handle, stats, identity) => {
    const known = cursor?.identity === identity && cursor.end <= stats.size ? cursor.end : undefined
    const ended = new Set<string>()
    let end = known
    if (known === stats.size) return { ended, cursor: { identity, end: known } }
    for await (const line of transcriptLines(handle, stats.size, stats.size, true)) {
      if (known !== undefined && line.end <= known) break
      end = Math.max(end ?? 0, line.end)
      if (line.text.includes('<task-id>') || line.text.includes('Successfully stopped task')) {
        try {
          const row = record(JSON.parse(line.text))
          if (row) for (const { id } of taskEnds(row)) ended.add(id)
        } catch {
          // 残缺的记录不影响其他行
        }
      }
      if (known === undefined && stats.size - line.start >= TASK_END_SCAN_BYTES) break
    }
    return { ended, cursor: { identity, end: end ?? 0 } }
  }, observed)
}

export async function readTerminalTranscript(
  sessionId: string, configDir?: string,
  cursor?: { before?: string; after?: string; subagentCursor?: string; includeImages?: true; quick?: true },
  onResolved?: (file: string, subagentsDir?: string) => void, fork?: TerminalForkTranscript, observed?: string,
): Promise<TranscriptPage> {
  const sourceId = fork?.sessionId ?? sessionId
  const result = await withTranscript(sourceId, configDir, async (handle, stats, identity, config, file) => {
    let bounds: TranscriptBounds = stats
    if (fork) {
      const end = await readCursor(handle, identity, 'after', fork.end, stats)
      if (!end) return
      bounds = { size: end.offset }
      // 同一来源的游标不能在原会话和分支之间混用。
      identity = JSON.stringify([identity, sessionId, fork.end])
    }
    const direction = cursor?.before !== undefined ? 'before' : cursor?.after !== undefined ? 'after' : undefined
    const position = direction && !(cursor?.before !== undefined && cursor?.after !== undefined)
      ? await readCursor(handle, identity, direction, cursor?.[direction], bounds) : undefined
    // 未写换行的尾行可能有图片。文件没变化时直接沿用游标，避免每次轮询都重读附件。
    const page: TranscriptPage = direction === 'after' && position?.atEnd && position.fileSize === bounds.size
      ? { entries: [], after: cursor?.after, ...(position.offset < bounds.size ? { incompleteTail: true as const } : {}) }
      : await readPage(handle, identity, sourceId, bounds, cursor?.includeImages === true, position ? direction : undefined, position,
        cursor?.quick === true)
    const children = !fork && onResolved && AGENT_CAPABILITIES.claude.terminalSubagents && direction !== 'before'
      ? await readSubagents(config, file, handle, stats, sessionId, visibleText)
        .catch(() => ({ agents: [], directory: undefined }))
      : undefined
    if (fork) {
      // 来源的残缺尾行不会成为分支历史。设置和发送回执只取分支自己的记录。
      delete page.incompleteTail
      delete page.reportedModel
      delete page.reportedEffort
      delete page.reportedFastMode
      delete page.enqueueDigest
      delete page.enqueueImages
      delete page.enqueueTextDigest
    }
    if (children) {
      // 即使主记录没有新行，后台子任务也可能独立更新。版本绑定主文件身份，不接受客户端路径。
      page.subagentCursor = createHmac('sha256', cursorKey).update(identity).update(JSON.stringify(children.agents)).digest('base64url')
      if (page.subagentCursor !== cursor?.subagentCursor || !position) page.subagents = children.agents
    }
    return { page: direction && !position ? { ...page, reset: true } : page,
      file: !fork && direction !== 'before' ? file : undefined, children: children?.directory }
  }, fork ? undefined : observed)
  if (!result) return unavailable()
  if (result.file) onResolved?.(result.file, result.children)
  return result.page
}
