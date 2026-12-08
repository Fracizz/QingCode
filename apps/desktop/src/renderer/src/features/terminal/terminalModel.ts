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

/** order 为用户拖动后保存的标签顺序；未出现在其中的终端（新建或其他客户端启动）按启动时间排在后面。 */
export function restoreTerminalTabs(terminals: TermInfo[], cwd: string, activeId: string | null, order: readonly string[] = []) {
  const rank = new Map(order.map((termId, index) => [termId, index]))
  const tabs = terminals.filter((terminal) => {
    const windows = terminal.backend === 'conpty'
    return terminalPathKey(terminal.cwd, windows) === terminalPathKey(cwd, windows)
  })
    .sort((left, right) => (rank.get(left.termId) ?? Infinity) - (rank.get(right.termId) ?? Infinity)
      || left.startedAt - right.startedAt)
  const active = tabs.find((terminal) => terminal.termId === activeId)
    ?? tabs.find((terminal) => terminal.alive)
    ?? tabs[0]
  return { tabs, activeId: active?.termId ?? null }
}

/** 把 termId 移到 anchorId 之前或之后；无变化时返回原数组。 */
export function moveTerminalTab<T extends { termId: string }>(tabs: T[], termId: string, anchorId: string, after: boolean): T[] {
  const tab = tabs.find((item) => item.termId === termId)
  if (!tab || termId === anchorId) return tabs
  const moved = tabs.filter((item) => item.termId !== termId)
  const anchor = moved.findIndex((item) => item.termId === anchorId)
  if (anchor === -1) return tabs
  moved.splice(anchor + Number(after), 0, tab)
  return moved.every((item, index) => item === tabs[index]) ? tabs : moved
}

/** 标签默认名称的序号按启动先后固定，拖动排序后不跟着变。 */
export function terminalTabNumbers(tabs: readonly TermInfo[]): Map<string, number> {
  const sorted = [...tabs].sort((left, right) => left.startedAt - right.startedAt)
  return new Map(sorted.map((tab, index) => [tab.termId, index + 1]))
}

export { planTerminalReplay } from '@qn/codex-client'
