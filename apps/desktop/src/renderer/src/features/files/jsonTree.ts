/** 标量保留原文，大整数、小数位和指数写法按文件内容显示，不经过 number 转换。 */
export type JsonNode =
  | { kind: 'object' | 'array'; entries: JsonEntry[] }
  | { kind: 'string' | 'number' | 'boolean' | 'null' | 'invalid'; text: string }

/** 按原文顺序保存，重复的键也各自保留。 */
export type JsonEntry = { key: string; value: JsonNode }

export class JsonParseError extends Error {
  constructor(readonly line: number, readonly column: number, readonly reason: 'syntax' | 'comment' | 'depth') {
    super(`JSON ${reason} error at ${line}:${column}`)
    this.name = 'JsonParseError'
  }
}

/** 远超实际文件的嵌套层数，避免异常内容耗尽调用栈。 */
const MAX_DEPTH = 1000
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
const ESCAPE = /\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/y

/** 去掉引号并还原转义字符。 */
export function jsonStringValue(text: string): string {
  return text.includes('\\') ? JSON.parse(text) as string : text.slice(1, -1)
}

export function parseJsonTree(text: string): JsonNode {
  let pos = text.startsWith('\uFEFF') ? 1 : 0

  function fail(reason?: 'depth'): never {
    const before = text.slice(0, pos).split('\n')
    const comment = text[pos] === '/' && (text[pos + 1] === '/' || text[pos + 1] === '*')
    throw new JsonParseError(before.length, before.at(-1)!.length + 1, reason ?? (comment ? 'comment' : 'syntax'))
  }
  function skipSpace(): void {
    while (text[pos] === ' ' || text[pos] === '\n' || text[pos] === '\t' || text[pos] === '\r') pos++
  }
  function match(pattern: RegExp): string {
    pattern.lastIndex = pos
    const found = pattern.exec(text)?.[0]
    if (!found) fail()
    pos += found.length
    return found
  }
  function string(): string {
    if (text[pos] !== '"') fail()
    const start = pos++
    while (text[pos] !== '"') {
      if (text[pos] === '\\') match(ESCAPE)
      else if (pos >= text.length || text.charCodeAt(pos) < 0x20) fail()
      else pos++
    }
    pos++
    return text.slice(start, pos)
  }
  function container(kind: 'object' | 'array', depth: number): JsonNode {
    if (depth > MAX_DEPTH) fail('depth')
    const close = kind === 'object' ? '}' : ']'
    const entries: JsonEntry[] = []
    pos++
    skipSpace()
    if (text[pos] === close) {
      pos++
      return { kind, entries }
    }
    for (;;) {
      let key = String(entries.length)
      if (kind === 'object') {
        skipSpace()
        key = jsonStringValue(string())
        skipSpace()
        if (text[pos] !== ':') fail()
        pos++
      }
      entries.push({ key, value: value(depth + 1) })
      if (text[pos] === close) {
        pos++
        return { kind, entries }
      }
      if (text[pos] !== ',') fail()
      pos++
    }
  }
  /** 结束时已跳过值后面的空白。 */
  function value(depth: number): JsonNode {
    skipSpace()
    const char = text[pos]
    let node: JsonNode
    if (char === '{') node = container('object', depth)
    else if (char === '[') node = container('array', depth)
    else if (char === '"') node = { kind: 'string', text: string() }
    else {
      const word = ['true', 'false', 'null'].find((item) => text.startsWith(item, pos))
      if (word) {
        pos += word.length
        node = { kind: word === 'null' ? 'null' : 'boolean', text: word }
      } else node = { kind: 'number', text: match(NUMBER) }
    }
    skipSpace()
    return node
  }

  const root = value(0)
  if (pos < text.length) fail()
  return root
}

/**
 * JSON Lines：每个非空行是一条记录，键为所在行号。日志里常有写了一半的行，保留原文，不影响其他行；
 * 没有一行有效时报告第一处错误。partial 表示末行可能只加载了一半，解析失败时略过。
 */
export function parseJsonLines(text: string, partial = false): JsonNode {
  const entries: JsonEntry[] = []
  let firstError: JsonParseError | undefined
  const lines = text.split('\n')
  lines.forEach((line, index) => {
    if (!line.trim()) return
    try {
      entries.push({ key: String(index + 1), value: parseJsonTree(line) })
    } catch (error) {
      if (!(error instanceof JsonParseError)) throw error
      if (partial && index === lines.length - 1) return
      firstError ??= new JsonParseError(index + 1, error.column, error.reason)
      entries.push({ key: String(index + 1), value: { kind: 'invalid', text: line.trim() } })
    }
  })
  if (firstError && entries.every(({ value }) => value.kind === 'invalid')) throw firstError
  return { kind: 'array', entries }
}

export type JsonRow = { id: string; parent: string | null; depth: number } & (
  | { kind: 'node'; label: string | null; indexed: boolean; node: JsonNode; expanded?: boolean }
  | { kind: 'more'; shown: number; remaining: number }
)

export const JSON_BATCH = 100
/** 顶层子项不多时才默认展开第二层，避免长列表一打开就铺满。 */
const AUTO_EXPAND_ENTRIES = 20

/** 把当前展开的节点排成行。id 由各层序号组成，重复的键也不会混淆。 */
export function jsonRows(
  root: JsonNode, expanded: ReadonlyMap<string, boolean>, shown: ReadonlyMap<string, number>,
): JsonRow[] {
  const rows: JsonRow[] = []
  function add(node: JsonNode, id: string, parent: string | null, depth: number, label: string | null, indexed: boolean): void {
    if (!('entries' in node) || node.entries.length === 0) {
      rows.push({ kind: 'node', id, parent, depth, label, indexed, node })
      return
    }
    const open = expanded.get(id) ??
      (depth === 0 || (depth === 1 && 'entries' in root && root.entries.length <= AUTO_EXPAND_ENTRIES))
    rows.push({ kind: 'node', id, parent, depth, label, indexed, node, expanded: open })
    if (!open) return
    const count = Math.min(shown.get(id) ?? JSON_BATCH, node.entries.length)
    for (let index = 0; index < count; index++) {
      const entry = node.entries[index]!
      add(entry.value, `${id}/${index}`, id, depth + 1, entry.key, node.kind === 'array')
    }
    if (count < node.entries.length) {
      rows.push({ kind: 'more', id: `${id}/more`, parent: id, depth: depth + 1, shown: count, remaining: node.entries.length - count })
    }
  }
  add(root, '0', null, 0, null, false)
  return rows
}
