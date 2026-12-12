// Program Status Protocol（OSC 7501）的终端侧实现：CLI 把自己的状态写进输出流，终端只读取并应答能力查询。
// 规范：https://www.superlogical.com/rex/docs/build/program-status
// 思路参考 Orca（MIT，src/shared/program-status 的语法、流式扫描与记录生命周期），按本项目风格重写，
// 且只关心根记录（id 为空），子记录一律忽略。
// 合规：只读输出、回答终端能力查询，不改用户配置，见 docs/agent-adapters.md §2.2。
// 日志约束：msg 可能含提示词内容，本文件不输出任何日志，调用方也不得记录。
import type { TermAgentBlockKind, TermAgentState } from './types'

const OSC_PREFIX = '\x1b]7501;'
const STATES: readonly TermAgentState[] = ['idle', 'working', 'blocked', 'done', 'error']
const KINDS: readonly TermAgentBlockKind[] = ['permission', 'question', 'auth']

/** 终端对查询 `?` 的唯一应答：列出可接受的 state 与 kind，让新版本 CLI 知道能力范围。 */
export const PROGRAM_STATUS_QUERY_REPLY = `${OSC_PREFIX}?:states=${STATES.join(',')}:kinds=${KINDS.join(',')}\x1b\\`

/** 规范限制整条序列 ≤ 4096 字节，`ESC ] 7501 ;` 与 `ESC \` 占 9 字节。 */
export const PROGRAM_STATUS_MAX_BODY_BYTES = 4087
const MAX_KEY_BYTES = 16
const MAX_MSG_ENCODED = 2732
const MAX_MSG_DECODED = 2048
const MAX_TITLE_ENCODED = 256
const MAX_ID_LENGTH = 128
const MAX_ID_DEPTH = 8
/** 输出给客户端的 msg 上限（按码点计）。 */
export const PROGRAM_STATUS_MSG_MAX_CHARS = 200
/** `OSC 133;A` 后面允许跟的选项长度上限。 */
const MAX_PROMPT_START_OPTIONS = 512

const KEY_RE = /^[a-z]+$/
const VALUE_RE = /^[A-Za-z0-9_.,+/=-]*$/
const SEGMENT_RE = /^[A-Za-z0-9_.+-]{1,32}$/
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/
// 规范要求解码后含 C0/DEL/C1 控制字符的文本整条丢弃
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/

const utf8 = new TextDecoder('utf-8', { fatal: true })

/** 根记录上报的内容；子记录与 clear 之外的字段（progress、app、title）不关心。 */
export type ProgramStatusReport = {
  /** null 表示根记录 */
  id: string | null
  state: TermAgentState | 'clear'
  kind?: TermAgentBlockKind
  msg?: string
}

export type ProgramStatusMessage = { type: 'query' } | { type: 'report'; report: ProgramStatusReport }

export function isProgramStatusQueryBody(body: string): boolean {
  return body.trim() === '?'
}

function isValidId(id: string): boolean {
  if (id.length > MAX_ID_LENGTH) return false
  const segments = id.split('/')
  return segments.length <= MAX_ID_DEPTH && segments.every((segment) => SEGMENT_RE.test(segment))
}

/** 解码单行文本；非法 base64、超长、非法 UTF-8 或含控制字符时返回 null，整条报文作废。 */
function decodeText(encoded: string, maxDecoded: number): string | null {
  if (!BASE64_RE.test(encoded)) return null
  const unpadded = encoded.replace(/=+$/, '')
  if (unpadded.length % 4 === 1) return null
  const bytes = Buffer.from(unpadded, 'base64')
  if (bytes.byteLength > maxDecoded) return null
  let text: string
  try {
    text = utf8.decode(bytes)
  } catch {
    return null
  }
  return CONTROL_RE.test(text) ? null : text
}

/** 按码点截断，避免把代理对切成两半。 */
function clampMsg(text: string): string {
  const chars = Array.from(text)
  return chars.length > PROGRAM_STATUS_MSG_MAX_CHARS ? chars.slice(0, PROGRAM_STATUS_MSG_MAX_CHARS).join('') : text
}

/** 解析 `OSC 7501 ;` 与终止符之间的内容。null 表示忽略（无 state、id 非法、超限）。 */
export function parseProgramStatusBody(body: string): ProgramStatusMessage | null {
  // 扫描器已限长，但本函数对外导出，自身也要有界。
  if (Buffer.byteLength(body, 'utf8') > PROGRAM_STATUS_MAX_BODY_BYTES) return null
  if (isProgramStatusQueryBody(body)) return { type: 'query' }
  const pairs = new Map<string, string>()
  let msg: string | undefined
  for (const pair of body.split(':')) {
    const equals = pair.indexOf('=')
    if (equals === -1) continue
    const key = pair.slice(0, equals).trim()
    const value = pair.slice(equals + 1).trim()
    // 每个出现位置都检查上限，后面的重复键不能洗白前面的超限值。
    if (
      Buffer.byteLength(key, 'utf8') > MAX_KEY_BYTES ||
      (key === 'msg' && Buffer.byteLength(value, 'utf8') > MAX_MSG_ENCODED) ||
      (key === 'title' && Buffer.byteLength(value, 'utf8') > MAX_TITLE_ENCODED) ||
      (key === 'id' && !isValidId(value))
    ) return null
    // 语法不合的键值对跳过，其余部分照常生效。
    if (!KEY_RE.test(key) || !VALUE_RE.test(value)) continue
    if (key === 'msg') {
      const text = decodeText(value, MAX_MSG_DECODED)
      if (text === null) return null
      msg = text
      continue
    }
    pairs.set(key, value)
  }
  const state = pairs.get('state')
  if (state === undefined || (state !== 'clear' && !STATES.includes(state as TermAgentState))) return null
  const kind = pairs.get('kind')
  return {
    type: 'report',
    report: {
      id: pairs.get('id') ?? null,
      state: state as ProgramStatusReport['state'],
      // kind 只对 blocked 有意义
      ...(state === 'blocked' && kind !== undefined && KINDS.includes(kind as TermAgentBlockKind)
        ? { kind: kind as TermAgentBlockKind }
        : {}),
      ...(msg ? { msg: clampMsg(msg) } : {}),
    },
  }
}

// ---- 流式扫描 ----

/** 输出流里与记录生命周期有关的事件，按字节顺序。 */
export type ProgramStatusEvent =
  | ProgramStatusMessage
  // 规范把记录寿命绑在新的 shell 提示符（OSC 133;A）与完全复位（ESC c）上
  | { type: 'prompt-start' }
  | { type: 'full-reset' }

const PROMPT_START_MARKER = '\x1b]133;A'
const FULL_RESET_MARKER = '\x1bc'
const MARKERS = [OSC_PREFIX, PROMPT_START_MARKER, FULL_RESET_MARKER] as const

/** 数据末尾可能继续长成标记的最长前缀（跨分块续接用）。 */
function markerPrefixCarry(data: string): string {
  const lastEsc = data.lastIndexOf('\x1b')
  if (lastEsc === -1 || data.length - lastEsc >= OSC_PREFIX.length) return ''
  const suffix = data.slice(lastEsc)
  return MARKERS.some((marker) => marker.length > suffix.length && marker.startsWith(suffix)) ? suffix : ''
}

/** 终止符：BEL、ST，或（如 xterm）未被消费的其他 ESC；CAN/SUB 表示中止；找不到返回 null。 */
type FrameEnd = { index: number; length: number; aborted?: true }

function findTerminator(data: string, from: number, limit: number): FrameEnd | null {
  const end = Math.min(limit, data.length)
  for (let index = from; index < end; index++) {
    const code = data.charCodeAt(index)
    if (code === 0x07) return { index, length: 1 }
    if (code === 0x18 || code === 0x1a) return { index, length: 1, aborted: true }
    if (code === 0x1b && index + 1 < data.length) {
      return { index, length: data.charCodeAt(index + 1) === 0x5c ? 2 : 0 }
    }
  }
  return null
}

/** 单个 PTY 输出流的有状态扫描器；不改写数据，只产出事件。 */
export function createProgramStatusScanner(): (data: string) => ProgramStatusEvent[] {
  let pending = ''
  return (data) => {
    if (pending.length === 0 && !data.includes('\x1b')) return []
    if (
      pending.length === 0 &&
      !data.includes(OSC_PREFIX) &&
      !data.includes(PROMPT_START_MARKER) &&
      !data.includes(FULL_RESET_MARKER)
    ) {
      pending = markerPrefixCarry(data)
      return []
    }
    const combined = pending + data
    pending = ''
    const events: ProgramStatusEvent[] = []
    let cursor = 0
    while (cursor < combined.length) {
      const esc = combined.indexOf('\x1b', cursor)
      if (esc === -1) break
      if (combined.startsWith(FULL_RESET_MARKER, esc)) {
        cursor = esc + FULL_RESET_MARKER.length
        events.push({ type: 'full-reset' })
        continue
      }
      if (combined.startsWith(PROMPT_START_MARKER, esc)) {
        const afterMark = esc + PROMPT_START_MARKER.length
        const next = combined.charCodeAt(afterMark)
        // `133;AB` 是另一种标记，只认完整的 133;A（后接终止符或 `;选项`）。
        const isPromptStart = next === 0x07 || next === 0x1b || next === 0x3b
        const terminator = isPromptStart ? findTerminator(combined, afterMark, afterMark + MAX_PROMPT_START_OPTIONS) : null
        if (terminator !== null) {
          cursor = terminator.index + terminator.length
          if (!terminator.aborted) events.push({ type: 'prompt-start' })
          continue
        }
        if ((Number.isNaN(next) || isPromptStart) && combined.length - afterMark < MAX_PROMPT_START_OPTIONS) {
          pending = combined.slice(esc)
          break
        }
        cursor = afterMark
        continue
      }
      if (!combined.startsWith(OSC_PREFIX, esc)) {
        if (combined.length - esc < OSC_PREFIX.length) {
          pending = markerPrefixCarry(combined.slice(esc))
          if (pending.length > 0) break
        }
        cursor = esc + 1
        continue
      }
      const bodyStart = esc + OSC_PREFIX.length
      const terminator = findTerminator(combined, bodyStart, bodyStart + PROGRAM_STATUS_MAX_BODY_BYTES + 1)
      if (terminator === null) {
        // 多留 1：末尾的 ESC 可能是已达上限的正文后面 ST 的前半。
        const retainable = PROGRAM_STATUS_MAX_BODY_BYTES + (combined.endsWith('\x1b') ? 1 : 0)
        if (combined.length - bodyStart <= retainable) {
          pending = combined.slice(esc)
          break
        }
        // 超过序列上限：整条丢弃，从引导符之后继续。
        cursor = bodyStart
        continue
      }
      cursor = terminator.index + terminator.length
      const message = terminator.aborted ? null : parseProgramStatusBody(combined.slice(bodyStart, terminator.index))
      if (message) events.push(message)
    }
    return events
  }
}

// ---- 根记录跟踪 ----

export type ProgramRoot = {
  state: TermAgentState
  kind?: TermAgentBlockKind
  msg?: string
}

/** 一个终端的 OSC 7501 根记录。feed 返回是否出现查询、根记录是否变化。 */
export class ProgramStatusTracker {
  private readonly scan = createProgramStatusScanner()
  root: ProgramRoot | null = null

  feed(text: string): { query: boolean; changed: boolean; blocked: boolean } {
    let query = false
    let changed = false
    let blocked = false
    for (const event of this.scan(text)) {
      switch (event.type) {
        case 'query':
          query = true
          break
        case 'report':
          // 即使同一块末尾已恢复空闲，命令面板也不能跨过中途出现的审批继续发按键。
          if (event.report.id === null && event.report.state === 'blocked') blocked = true
          changed = this.apply(event.report) || changed
          break
        case 'prompt-start':
          // done/error 是结果，程序结束后仍留给用户看；其余状态随程序结束清除
          if (this.root && this.root.state !== 'done' && this.root.state !== 'error') changed = this.reset() || changed
          break
        case 'full-reset':
          changed = this.reset() || changed
          break
      }
    }
    return { query, changed, blocked }
  }

  /** 清除记录；返回是否有变化。 */
  reset(): boolean {
    const had = this.root !== null
    this.root = null
    return had
  }

  private apply(report: ProgramStatusReport): boolean {
    // 子记录不关心：只看根记录
    if (report.id !== null) return false
    if (report.state === 'clear') return this.reset()
    const next: ProgramRoot = {
      state: report.state,
      ...(report.kind ? { kind: report.kind } : {}),
      ...(report.msg ? { msg: report.msg } : {}),
    }
    const prev = this.root
    this.root = next
    return !prev || prev.state !== next.state || prev.kind !== next.kind || prev.msg !== next.msg
  }
}
