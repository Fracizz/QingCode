import { describe, expect, it } from 'vitest'
import type { TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import { fitTerminalChatHistory, rememberTerminalChatHistory, terminalChatHistorySnapshot, type TerminalChatHistorySnapshot } from './terminalChatHistoryCache'
import { terminalTranscriptItems } from './terminalTranscript'

const image = (id: string, size: number): TerminalTranscriptEntry =>
  ({ kind: 'user', id, text: id, imageCount: 1, images: [`data:image/png;base64,${'A'.repeat(size)}`] })

function snapshot(entries: TerminalTranscriptEntry[], earlierPages: TerminalChatHistorySnapshot['earlierPages']): TerminalChatHistorySnapshot {
  return {
    version: 1, entries, earlierPages, baseBefore: 'base', before: earlierPages?.[0]?.before ?? 'base', after: 'end',
    confirmedSteers: [], view: { items: terminalTranscriptItems(entries), subagents: undefined, tokenUsage: undefined },
  }
}

describe('终端聊天历史缓存', () => {
  it('单个会话超过上限时从最旧的页整页舍去，换成保留页的游标并重算视图', () => {
    const MB = 1024 * 1024
    // 从旧到新：两页补读（各 2MB），最近一页 1MB。
    const entries = [image('p2-a', MB), image('p2-b', MB), image('p1', 2 * MB), image('recent', MB)]
    const fitted = fitTerminalChatHistory(snapshot(entries, [{ count: 2, before: undefined }, { count: 1, before: 'p2' }]))!
    expect(fitted.snapshot.entries.map(({ id }) => id)).toEqual(['p1', 'recent'])
    expect(fitted.snapshot.before).toBe('p2')
    expect(fitted.snapshot.earlierPages).toEqual([{ count: 1, before: 'p2' }])
    expect(fitted.snapshot.view.items.map(({ id }) => id)).toEqual(['p1', 'recent'])
    expect(fitted.snapshot.view.history?.hasUser).toBe(true)
    expect(fitted.chars).toBeLessThan(4 * MB)

    const onlyRecent = fitTerminalChatHistory(snapshot([image('p1', 4 * MB), image('recent', MB)], [{ count: 1, before: 'p2' }]))!
    expect(onlyRecent.snapshot.entries.map(({ id }) => id)).toEqual(['recent'])
    expect(onlyRecent.snapshot.before).toBe('base')
  })

  it('页数与条目对不上时不裁剪；最近一页本身超过总上限时不缓存', () => {
    const MB = 1024 * 1024
    const entries = [image('a', 3 * MB), image('b', 3 * MB)]
    expect(fitTerminalChatHistory(snapshot(entries, [{ count: 5, before: 'x' }]))?.snapshot.entries).toHaveLength(2)
    expect(fitTerminalChatHistory(snapshot([image('huge', 17 * MB)], []))).toBeUndefined()
  })

  it('超限的会话裁剪后仍留在缓存里，返回时可直接显示', () => {
    const MB = 1024 * 1024
    const entries = [image('old', 6 * MB), image('recent', MB)]
    rememberTerminalChatHistory('big', snapshot(entries, [{ count: 1, before: 'older' }]))
    expect(terminalChatHistorySnapshot('big')?.entries.map(({ id }) => id)).toEqual(['recent'])
    expect(terminalChatHistorySnapshot('big')?.before).toBe('base')
  })
})
