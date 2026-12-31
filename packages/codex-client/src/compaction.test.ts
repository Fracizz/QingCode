import { describe, expect, it } from 'vitest'
import type { ServerNotification, Thread } from './codex-types'
import { compactionTokensLabel, isCompactionItem } from './compaction'
import { applyNotification, emptyState, loadThread, type ConversationState } from './conversation'

const note = (method: string, params: Record<string, unknown>) =>
  ({ method, params: { threadId: 't', turnId: 'turn', ...params } }) as unknown as ServerNotification
const usage = (totalTokens: number) => note('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens } } })
const compaction = (fields: Record<string, unknown> = {}) => ({ type: 'contextCompaction', id: 'c', ...fields })
const reduce = (notes: ServerNotification[], state: ConversationState = emptyState()) => notes.reduce(applyNotification, state)
const row = (state: ConversationState) => {
  const item = state.threads.t!.items.find(isCompactionItem)!
  return [item.summary, compactionTokensLabel(item)]
}

describe('compaction rows', () => {
  it('shows the counts reported by Claude and pi', () => {
    const started = reduce([note('item/started', { item: compaction({ status: 'inProgress' }) })])
    expect(row(started)).toEqual(['正在压缩对话…', ''])
    expect(row(reduce([note('item/completed', {
      item: compaction({ status: 'completed', tokensBefore: 381_518, tokensAfter: 33_676 }) })], started)))
      .toEqual(['上下文已压缩', '(382K → 33.7K token)'])
  })

  it('derives Codex counts from the usage reported while compacting, and keeps them on reload', () => {
    // The summarization request is counted first, then Codex reports the rebuilt context.
    const state = reduce([usage(250_000), note('item/started', { item: compaction() }), usage(260_000), usage(18_400),
      note('item/completed', { item: compaction() }), usage(30_000)])
    expect(row(state)).toEqual(['上下文已压缩', '(250K → 18.4K token)'])
    const reloaded = loadThread(state, { id: 't', turns: [{ id: 'turn', status: 'completed', items: [compaction()] }] } as unknown as Thread)
    expect(row(reloaded)).toEqual(['上下文已压缩', '(250K → 18.4K token)'])
  })

  it.each([
    ['no usage update arrives', []],
    ['the usage did not shrink', [usage(260_000)]],
  ])('omits the counts when %s', (_name, updates) => {
    const state = reduce([usage(250_000), note('item/started', { item: compaction() }), ...updates,
      note('item/completed', { item: compaction() })])
    expect(row(state)).toEqual(['上下文已压缩', ''])
  })

  it('replaces the progress text when the compaction fails or is interrupted', () => {
    const started = reduce([usage(250_000), note('item/started', { item: compaction({ status: 'inProgress' }) }), usage(10)])
    const finish = (status: string) => row(reduce([note('item/completed', { item: compaction({ status }) })], started))
    expect(finish('failed')).toEqual(['对话压缩失败', ''])
    expect(finish('interrupted')).toEqual(['对话压缩已中断', ''])
  })
})
