import { isAbsolutePath, joinPath, normalizePath, projectPathKey } from './fileLocations'

// 只给紧随目录说明的 Markdown 文件列表补路径，避免把普通段落里的版本号、命令当成文件。
const directoryLine = /^ {0,3}(?:[^ \t`][^`]*)?`([^`]+)`\s*((?:目录)?[下中])?\s*[:：]\s*$/
const fileLine = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+`([^`]+\.[a-z][\w+~-]{0,15})`\s*$/i
const invalid = /[?#%*<>|"\x00-\x1f]|(^|[\\/])\.\.([\\/]|$)|^~/

function listDirectory(line: string, cwd: string): string | undefined {
  const header = directoryLine.exec(line)
  const base = header?.[1]
  if (!base || (!header?.[2] && !/[\\/]$/.test(base))) return
  if (invalid.test(base) || base.replace(/^[a-z]:[\\/]/i, '').includes(':')) return
  return isAbsolutePath(base) ? normalizePath(base) : joinPath(cwd, base)
}

/** 行号与 Markdown 的 position.start.line 一致。同名文件可在不同清单和普通正文中出现。 */
export function replyListFiles(text: string, cwd: string): Map<number, string> {
  const files = new Map<number, string>()
  if (!isAbsolutePath(cwd) || !text.includes('`')) return files
  const root = projectPathKey(cwd).replace(/\/$/, '') + '/'
  let directory: string | undefined
  let fence: string | undefined
  const lines = text.split(/\r\n?|\n/)
  for (const [index, line] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = undefined
      continue
    }
    if (marker) {
      fence = marker
      directory = undefined
      continue
    }
    if (!line.trim()) continue
    const name = fileLine.exec(line)?.[1]
    if (!directory || !name) {
      directory = listDirectory(line, cwd)
      continue
    }
    if (invalid.test(name) || name.includes(':') || isAbsolutePath(name)) continue
    // 已经从项目根写全的路径不用再次拼接目录。
    const fromRoot = joinPath(cwd, name)
    const prefix = projectPathKey(directory).replace(/\/$/, '') + '/'
    const path = projectPathKey(fromRoot).startsWith(prefix) ? fromRoot : joinPath(directory, name)
    if (projectPathKey(path).startsWith(root)) files.set(index + 1, path)
  }
  return files
}
