import type { TermInfo } from '@qn/protocol'
import { normalizePath } from '../files/fileLinks'

export function terminalPathKey(path: string, windows: boolean): string {
  if (windows) return normalizePath(path, 'windows').replace(/\\/g, '/').toLowerCase()
  // POSIX 路径中的反斜杠是普通字符，不参与目录划分。
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return '/' + parts.join('/')
}

export function restoreTerminalTabs(terminals: TermInfo[], cwd: string, activeId: string | null) {
  const tabs = terminals.filter((terminal) => {
    const windows = terminal.backend === 'conpty'
    return terminalPathKey(terminal.cwd, windows) === terminalPathKey(cwd, windows)
  })
    .sort((left, right) => left.startedAt - right.startedAt)
  const active = tabs.find((terminal) => terminal.termId === activeId)
    ?? tabs.find((terminal) => terminal.alive)
    ?? tabs[0]
  return { tabs, activeId: active?.termId ?? null }
}

export { planTerminalReplay } from '@qn/codex-client'
