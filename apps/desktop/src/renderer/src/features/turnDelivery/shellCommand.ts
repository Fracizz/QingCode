/** 一个单词由字面量、变量引用和无法静态确定的片段（命令替换、通配符等）组成。 */
type WordPart = string | { name: string } | null
type Word = { parts: WordPart[]; raw: string }
type Token = { word: Word } | { op: string; body?: string }

export type ShellCommand = {
  /** 去掉开头变量赋值后的原文单词，用于展示和识别程序。 */
  raw: string[]
  /** 各单词的实际值，无法确定时为 undefined。 */
  args: (string | undefined)[]
  /** 输出重定向的目标。 */
  outputs: string[]
  heredoc?: string
  /** 只有变量赋值的语句：变量名到原文。 */
  assigns?: Record<string, string>
}
/** 以 && 或 || 相连的管道。or 表示含 ||，background 表示以 & 结尾。 */
export type ShellList = { pipelines: ShellCommand[][]; or: boolean; background: boolean }

const UNIX_SHELL = /^(?:\S*[/\\])?(?:bash|sh|zsh)(?:\.exe)?\s+-[il]*c\s+/i
const POWERSHELL = /^"?(?:(?:[a-z]:)?[/\\][^"'\r\n]*[/\\])?(?:pwsh|powershell)(?:\.exe)?"?\s+(?:(?:-NoProfile|-NoLogo|-NonInteractive)\s+)*-Command\s+/i
const OPERATORS = ['&>>', '<<<', '<<-', '&&', '||', '|&', ';;', '&>', '>>', '>|', '>&', '<<', '<&', '|', ';', '&', '\n', '>', '<', '(', ')']
const CONTROL = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'foreach', 'while', 'until', 'do', 'done', 'case', 'esac', 'function', 'select', 'try', '{', '}', '!'])
const ASSIGN = /^([A-Za-z_]\w*)=/

/** 跳过 $(...)，返回右括号之后的位置。 */
function skipSubstitution(source: string, start: number): number {
  let depth = 0
  for (let index = start; index < source.length; index++) {
    const char = source[index]!
    if (char === '\\') index++
    else if (char === "'" || char === '"') {
      const end = source.indexOf(char, index + 1)
      if (end < 0) return source.length
      index = end
    } else if (char === '(') depth++
    else if (char === ')' && --depth === 0) return index + 1
  }
  return source.length
}

/** 引号未闭合时返回 undefined，避免把残缺命令的内容当成语句。 */
function tokenize(source: string, powershell: boolean): Token[] | undefined {
  const tokens: Token[] = []
  const heredocs: { op: { op: string; body?: string }; end: string; tabs: boolean }[] = []
  const escape = powershell ? '`' : '\\'
  let parts: WordPart[] | undefined
  let begin = 0
  let index = 0
  const add = (part: WordPart) => {
    if (!parts) {
      parts = []
      begin = index
    }
    const last = parts.length - 1
    if (typeof part === 'string' && typeof parts[last] === 'string') parts[last] += part
    else parts.push(part)
  }
  const flush = () => {
    if (!parts) return
    const word = { parts, raw: source.slice(begin, index) }
    parts = undefined
    const previous = tokens.at(-1)
    if (previous && 'op' in previous && previous.op.startsWith('<<') && previous.op !== '<<<') {
      heredocs.push({ op: previous, end: word.raw.replace(/['"\\]/g, ''), tabs: previous.op === '<<-' })
    } else tokens.push({ word })
  }
  /** 读取 $ 开头的片段并返回其后的位置。 */
  const dollar = (): number => {
    if (source[index + 1] === '(') {
      add(null)
      return skipSubstitution(source, index + 1)
    }
    const name = /^\$(?:\{(\w+)\}|(\w+|\?))/.exec(source.slice(index, index + 80))
    if (name && source[index + name[0].length] !== ':') {
      add({ name: name[1] ?? name[2]! })
      return index + name[0].length
    }
    if (source[index + 1] === '{') {
      add(null)
      const end = source.indexOf('}', index)
      return end < 0 ? source.length : end + 1
    }
    add(/[\w'"]/.test(source[index + 1] ?? '') ? null : '$')
    return index + 1
  }

  while (index < source.length) {
    const char = source[index]!
    if (powershell && char === '@' && /^@(['"])\r?\n/.test(source.slice(index, index + 4))) {
      const end = source.indexOf(`\n${source[index + 1]}@`, index + 2)
      if (end < 0) return undefined
      add(null)
      index = end + 3
    } else if (char === escape) {
      const next = source[index + 1] ?? ''
      const newline = /^\r?\n/.exec(source.slice(index + 1, index + 3))?.[0]
      if (newline) index += 1 + newline.length
      else {
        add(next)
        index += 2
      }
    } else if (char === "'") {
      const end = source.indexOf("'", index + 1)
      if (end < 0) return undefined
      add(source.slice(index + 1, end))
      index = end + 1
    } else if (char === '"') {
      add('')
      index++
      while (index < source.length && source[index] !== '"') {
        if (source[index] === escape) {
          const next = source[index + 1] ?? ''
          if (next !== '\n') add(powershell || /["$`\\]/.test(next) ? next : `\\${next}`)
          index += 2
        } else if (source[index] === '$') index = dollar()
        else if (source[index] === '`') {
          add(null)
          const end = source.indexOf('`', index + 1)
          if (end < 0) return undefined
          index = end + 1
        } else add(source[index++]!)
      }
      if (index >= source.length) return undefined
      index++
    } else if (char === '$') index = dollar()
    else if (char === '`') {
      add(null)
      const end = source.indexOf('`', index + 1)
      if (end < 0) return undefined
      index = end + 1
    } else if (char === '#' && !parts) {
      const end = source.indexOf('\n', index)
      index = end < 0 ? source.length : end
    } else if (/[ \t\r]/.test(char)) {
      flush()
      index++
    } else {
      const op = OPERATORS.find((value) => source.startsWith(value, index))
      if (!op) {
        // 路径中的通配符和花括号可能展开成多个文件，单独的 { 是语法符号。
        add(/[*?[]/.test(char) || (char === '{' && /\S/.test(source[index + 1] ?? '')) || (char === '~' && !parts) ? null : char)
        index++
        continue
      }
      if (/[<>]/.test(op)) {
        if (source[index + op.length] === '(' && op.length === 1) {
          add(null)
          index = skipSubstitution(source, index + 1)
          continue
        }
        // 紧贴重定向的数字是文件描述符。
        if (parts && /^\d+$/.test(source.slice(begin, index))) parts = undefined
      }
      flush()
      tokens.push({ op })
      index += op.length
      if (op !== '\n') continue
      for (const heredoc of heredocs.splice(0)) {
        const lines: string[] = []
        while (index < source.length) {
          const end = source.indexOf('\n', index)
          const line = source.slice(index, end < 0 ? undefined : end)
          index = end < 0 ? source.length : end + 1
          if ((heredoc.tabs ? line.replace(/^\t+/, '') : line).trimEnd() === heredoc.end) break
          lines.push(line)
        }
        heredoc.op.body = lines.join('\n')
      }
    }
  }
  flush()
  return tokens
}

/** Codex 把命令包在 bash -lc 或 pwsh -Command 里，取出实际脚本。 */
function unwrap(command: string): { script: string; powershell: boolean } {
  const source = command.trim()
  const unix = UNIX_SHELL.exec(source)
  if (unix) {
    const rest = source.slice(unix[0].length)
    const tokens = tokenize(rest, false)
    const first = tokens?.length === 1 ? tokens[0]! : undefined
    const literal = first && 'word' in first && first.word.parts.every((part) => typeof part === 'string')
    return { script: literal ? first.word.parts.join('') : rest, powershell: false }
  }
  const windows = POWERSHELL.exec(source)
  return windows ? { script: source.slice(windows[0].length).replace(/^(['"])([\s\S]*)\1$/, '$2').trim(), powershell: true }
    : { script: source, powershell: false }
}

/**
 * 把命令拆成顺序执行的语句，供识别验证和文件写入。
 * 分支、循环和子 shell 是否执行无从判断，遇到后停止解析并返回 complete: false。
 */
export function parseShell(command: string): { lists: ShellList[]; complete: boolean } {
  const { script, powershell } = unwrap(command)
  const tokens = tokenize(script, powershell)
  const lists: ShellList[] = []
  if (!tokens) return { lists, complete: false }
  const variables = new Map<string, string | undefined>()
  const resolve = (word: Word): string | undefined => {
    let value = ''
    for (const part of word.parts) {
      const text = typeof part === 'string' ? part : part ? variables.get(part.name) : undefined
      if (text === undefined) return undefined
      value += text
    }
    return value
  }
  let list: ShellList = { pipelines: [], or: false, background: false }
  let pipeline: ShellCommand[] = []
  let words: Word[] = []
  let outputs: string[] = []
  let heredoc: string | undefined

  const endCommand = () => {
    if (!words.length && !outputs.length) return
    const count = words.findIndex((word) => !ASSIGN.test(word.raw))
    const leading = count < 0 ? words : words.slice(0, count)
    const rest = words.slice(leading.length)
    const assigns: Record<string, string> = {}
    if (!rest.length) {
      for (const word of leading) {
        const name = ASSIGN.exec(word.raw)![1]!
        variables.set(name, resolve(word)?.slice(name.length + 1))
        assigns[name] = word.raw.slice(name.length + 1)
      }
    }
    pipeline.push({
      raw: rest.map((word) => word.raw), args: rest.map(resolve), outputs,
      ...(heredoc !== undefined ? { heredoc } : {}), ...(!rest.length && leading.length ? { assigns } : {}),
    })
    words = []
    outputs = []
    heredoc = undefined
  }
  const endPipeline = () => {
    endCommand()
    if (pipeline.length) list.pipelines.push(pipeline)
    pipeline = []
  }
  const endList = () => {
    endPipeline()
    if (list.pipelines.length) lists.push(list)
    list = { pipelines: [], or: false, background: false }
  }

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if ('word' in token) {
      if (!words.length && CONTROL.has(token.word.raw)) return { lists, complete: false }
      words.push(token.word)
      continue
    }
    const { op } = token
    if (op === '(' || op === ')' || op === ';;') return { lists, complete: false }
    if (op === '|' || op === '|&') endCommand()
    else if (op === '&&' || op === '||') {
      endPipeline()
      if (op === '||') list.or = true
    } else if (op === ';' || op === '&' || op === '\n') {
      // 管道符和 && 之后可以换行。
      const previous = tokens[index - 1]
      if (op === '\n' && previous && 'op' in previous && /^(?:\|&?|&&|\|\|)$/.test(previous.op)) continue
      if (op === '&') list.background = true
      endList()
    } else if (token.body !== undefined) heredoc = token.body
    else if (!op.startsWith('<<') || op === '<<<') {
      const target = tokens[index + 1]
      if (!target || !('word' in target)) continue
      index++
      const path = op.includes('>') ? resolve(target.word) : undefined
      if (path && !(op === '>&' && /^(?:\d+|-)$/.test(path))) outputs.push(path)
    }
  }
  endList()
  return { lists, complete: true }
}
