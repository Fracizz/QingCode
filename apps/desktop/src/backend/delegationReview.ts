import type { DelegationReviewFile } from '../shared/backendApi'

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const lenient = new TextDecoder('utf-8')

/** 还原 git 对非 ASCII、引号等字符的 C 风格转义（八进制字节序列），返回 UTF-8 解码后的路径。 */
export function unquoteGitPath(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"') || value.length < 2) return value
  const bytes: number[] = []
  const body = value.slice(1, -1)
  for (let index = 0; index < body.length; index++) {
    const char = body[index]!
    if (char !== '\\') {
      bytes.push(...Buffer.from(char, 'utf8'))
      continue
    }
    const next = body[++index]
    const octal = /^[0-7]{3}/.exec(body.slice(index, index + 3))
    if (octal) {
      bytes.push(parseInt(octal[0], 8))
      index += 2
    } else if (next === 'n') bytes.push(10)
    else if (next === 't') bytes.push(9)
    else if (next !== undefined) bytes.push(...Buffer.from(next, 'utf8'))
  }
  return lenient.decode(Buffer.from(bytes))
}

const stripPrefix = (path: string, prefix: 'a/' | 'b/') => (path.startsWith(prefix) ? path.slice(2) : path)

/** `diff --git a/P b/P` 的路径相同时，按长度就能无歧义地切开（路径可以含空格）。 */
function headerPaths(rest: string): { oldPath: string; newPath: string } | undefined {
  if (!rest.startsWith('"') && !rest.includes(' "')) {
    const length = (rest.length - 5) / 2
    if (Number.isInteger(length) && length > 0 && rest.startsWith('a/') && rest.slice(2 + length, 5 + length) === ' b/' &&
        rest.slice(2, 2 + length) === rest.slice(5 + length)) {
      const path = rest.slice(2, 2 + length)
      return { oldPath: path, newPath: path }
    }
  }
  // 带引号的路径，或新旧路径不同（重命名）：按引号或「 b/」切分，之后以 --- / +++ / rename 行为准。
  const quoted = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|.+)$/.exec(rest)
  if (!quoted) return
  return { oldPath: stripPrefix(unquoteGitPath(quoted[1]!), 'a/'), newPath: stripPrefix(unquoteGitPath(quoted[2]!), 'b/') }
}

type Parsed = Omit<DelegationReviewFile, 'diff'>

function parseChunk(text: string): Parsed {
  const lines = text.split('\n')
  const header = headerPaths(lines[0]!.slice('diff --git '.length)) ?? { oldPath: '', newPath: '' }
  let { oldPath, newPath } = header
  let added = false
  let deleted = false
  let renamed = false
  let binary = false
  let additions = 0
  let deletions = 0
  let inHunk = false
  for (const line of lines.slice(1)) {
    if (inHunk) {
      if (line.startsWith('+')) additions++
      else if (line.startsWith('-')) deletions++
      continue
    }
    if (line.startsWith('@@')) inHunk = true
    else if (line === 'GIT binary patch' || line.startsWith('Binary files ')) binary = true
    else if (line.startsWith('new file mode')) added = true
    else if (line.startsWith('deleted file mode')) deleted = true
    else if (line.startsWith('rename from ')) {
      renamed = true
      oldPath = unquoteGitPath(line.slice('rename from '.length))
    } else if (line.startsWith('rename to ')) newPath = unquoteGitPath(line.slice('rename to '.length))
    else if (line.startsWith('--- ') && line !== '--- /dev/null') oldPath = stripPrefix(unquoteGitPath(line.slice(4).replace(/\t$/, '')), 'a/')
    else if (line.startsWith('+++ ') && line !== '+++ /dev/null') newPath = stripPrefix(unquoteGitPath(line.slice(4).replace(/\t$/, '')), 'b/')
  }
  const path = deleted ? oldPath || newPath : newPath || oldPath
  return {
    path,
    ...(renamed && oldPath !== path ? { oldPath } : {}),
    status: added ? 'added' : deleted ? 'deleted' : renamed ? 'renamed' : 'modified',
    binary,
    additions: binary ? 0 : additions,
    deletions: binary ? 0 : deletions,
  }
}

/** 二进制文件只留头部（到 GIT binary patch 或首个 hunk 之前），不把 base85 数据或无法解码的内容带给界面。 */
function binaryHeader(text: string): string {
  const lines = text.split('\n')
  const cut = lines.findIndex((line) => line === 'GIT binary patch' || line.startsWith('@@'))
  return (cut >= 0 ? lines.slice(0, cut) : lines).join('\n').replace(/\n+$/, '') + '\n'
}

/**
 * 把 `git diff --binary` 的整份补丁按文件拆开。
 * 在字节层面切分（latin1 一一对应），每个文件单独按 UTF-8 解码；解码失败的文件标为 binary，只给头部。
 */
export function splitPatch(patch: string, encoding?: 'base64'): DelegationReviewFile[] {
  const bytes = encoding === 'base64' ? Buffer.from(patch, 'base64') : Buffer.from(patch, 'utf8')
  const lines = bytes.toString('latin1').split('\n')
  const chunks: string[][] = []
  for (const line of lines) {
    if (line.startsWith('diff --git ')) chunks.push([line])
    else chunks.at(-1)?.push(line)
  }
  return chunks.map((chunk) => {
    const raw = Buffer.from(chunk.join('\n'), 'latin1')
    let text: string
    let undecodable = false
    try {
      text = utf8.decode(raw)
    } catch {
      undecodable = true
      text = lenient.decode(raw)
    }
    const parsed = parseChunk(text)
    if (undecodable || parsed.binary) {
      return { ...parsed, binary: true, additions: 0, deletions: 0, diff: binaryHeader(text) }
    }
    return { ...parsed, diff: text.endsWith('\n') ? text : text + '\n' }
  })
}
