import type { ServerNotification } from './codex-types'
import { asRecord } from './conversationPayload'

/** 流式增量合并写入 store 的间隔：约 20 帧/秒，文字仍连贯，渲染次数降一个数量级。 */
export const STREAM_FLUSH_MS = 50

/** 只有纯追加的流式增量（文本、命令输出等）可以延后合并；状态类通知会触发副作用，必须立即应用。 */
export function isStreamDelta(notification: Pick<ServerNotification, 'method'>): boolean {
  return /(?:\/delta|Delta)$/.test(notification.method)
}

const CONCATENATED_DELTAS = new Set<string>([
  'item/agentMessage/delta', 'item/commandExecution/outputDelta', 'item/fileChange/outputDelta',
])

/** 相邻纯追加事件合成一次 reducer 更新，交错条目、轮次和带分段语义的推理增量保留原顺序。 */
function coalesceDeltas(notifications: ServerNotification[]): ServerNotification[] {
  const merged: ServerNotification[] = []
  let combined: Record<string, unknown> | undefined
  for (const notification of notifications) {
    const last = merged.at(-1)
    const params = asRecord(notification.params)
    const previous = asRecord(last?.params)
    if (last && previous && params && typeof params.delta === 'string' && typeof previous.delta === 'string' &&
        last.method === notification.method && CONCATENATED_DELTAS.has(last.method) &&
        typeof params.threadId === 'string' && typeof params.itemId === 'string' &&
        previous.threadId === params.threadId && previous.itemId === params.itemId && previous.turnId === params.turnId) {
      if (!combined) {
        combined = { ...previous }
        merged[merged.length - 1] = { ...last, params: combined } as ServerNotification
      }
      combined.delta = (combined.delta as string) + params.delta
    } else {
      combined = undefined
      merged.push(notification)
    }
  }
  return merged
}

/**
 * 按会话缓冲流式增量，定时合并成一次写入：逐条写入会让订阅会话的组件每个增量都重渲染，
 * 多会话并行时主线程被占满。调用方在应用其他通知或改写会话状态前先 flush(key)，保证写入顺序不变。
 */
export function createDeltaBuffer(
  apply: (key: string, notifications: ServerNotification[]) => void,
  delayMs = STREAM_FLUSH_MS,
) {
  const buffered = new Map<string, ServerNotification[]>()
  let timer: ReturnType<typeof setTimeout> | null = null

  const flush = (key: string): void => {
    const list = buffered.get(key)
    if (!list) return
    buffered.delete(key)
    apply(key, list.length === 1 ? list : coalesceDeltas(list))
  }

  const flushAll = (): void => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    for (const key of [...buffered.keys()]) flush(key)
  }

  return {
    push(key: string, notification: ServerNotification): void {
      const list = buffered.get(key)
      if (list) list.push(notification)
      else buffered.set(key, [notification])
      timer ??= setTimeout(flushAll, delayMs)
    },
    flush,
    flushAll,
    /** 丢弃某会话未写入的增量（会话被替换或断开时用）。 */
    drop(key: string): void {
      buffered.delete(key)
    },
  }
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/

/** 单块超过此长度时，流式期间直接显示原文，避免每批重新解析整段列表、表格或代码。 */
export const STREAM_MARKDOWN_BLOCK_LIMIT = 2_048
export const ASYNC_MARKDOWN_LIMIT = 6_144

type Fence = { char: string; length: number }
type MarkdownScan = { offset: number; start: number | null; fence: Fence | null }

export type MarkdownPreview = {
  text: string
  scan: MarkdownScan
  settled: readonly string[]
  tail: string | undefined
}

function scanMarkdownLine(scan: MarkdownScan, line: string): MarkdownScan {
  let fence = scan.fence
  const marker = FENCE.exec(line)?.[1]
  if (marker) {
    if (!fence) fence = { char: marker[0]!, length: marker.length }
    else if (marker[0] === fence.char && marker.length >= fence.length && line.trim() === marker) fence = null
  }
  const start = fence || line.trim() ? scan.start ?? scan.offset : null
  return { start, fence, offset: scan.offset + line.length + 1 }
}

/**
 * 追加时保留已经读过的完整行，只重新判断最后一个可能仍在变化的行。
 * 已完成的块按空行分隔，围栏内的空行不切。改写（例如完成事件附带修订文本）时重新拆分。
 */
export function markdownPreview(text: string, previous?: MarkdownPreview): MarkdownPreview {
  const cached = previous && text.startsWith(previous.text) ? previous : undefined
  if (cached?.text === text) return cached
  let scan: MarkdownScan = cached?.scan ?? { offset: 0, start: null, fence: null }
  const added: string[] = []
  for (let end = text.indexOf('\n', scan.offset); end >= 0; end = text.indexOf('\n', scan.offset)) {
    const next = scanMarkdownLine(scan, text.slice(scan.offset, end))
    if (scan.start !== null && next.start === null) added.push(text.slice(scan.start, scan.offset - 1))
    scan = next
  }
  const settled = added.length ? [...(cached?.settled ?? []), ...added] : cached?.settled ?? []
  const last = scanMarkdownLine(scan, text.slice(scan.offset))
  const tail = last.start !== null ? text.slice(last.start)
    : scan.start !== null ? text.slice(scan.start, scan.offset - 1) : undefined
  return { text, scan, settled, tail }
}

export function splitMarkdownBlocks(text: string): string[] {
  const { settled, tail } = markdownPreview(text)
  return tail === undefined ? [...settled] : [...settled, tail]
}

/** 保守地只复用字母开头的单行段落。空行分隔的这些块不会引入列表、定义或围栏等跨块语义。 */
export function canKeepMarkdownPreview({ settled, tail }: MarkdownPreview): boolean {
  const standaloneParagraph = (block: string) =>
    block.length <= STREAM_MARKDOWN_BLOCK_LIMIT && /^\p{L}/u.test(block) && !/[\r\n]/.test(block)
  return settled.every(standaloneParagraph) && (tail === undefined || standaloneParagraph(tail))
}
