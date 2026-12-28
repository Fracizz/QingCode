import { describe, expect, it } from 'vitest'
import type { ItemView, TerminalChatState } from '@qn/codex-client'
import { createConversationDelivery, turnDelivery } from '../turnDelivery/turnDeliveryModel'
import { terminalConversationDelivery, terminalDelivery } from './terminalDelivery'

type State = NonNullable<Parameters<typeof terminalDelivery>[0]>
const user = (id: string, extra: Partial<Extract<ItemView, { kind: 'user' }>> = {}): ItemView => ({ kind: 'user', id, text: id, ...extra })
const edit = (id: string): ItemView => ({ kind: 'fileChange', id, status: 'completed', changes: [{ path: `/repo/${id}`, kind: 'update' }] })
const command = (id: string, status: string, exitCode?: number): ItemView =>
  ({ kind: 'command', id, command: `pnpm test ${id}`, output: '', status, exitCode })
const state = (items: ItemView[], extra: Partial<TerminalChatState> = {}): State => ({ items, working: false, blocked: false, ...extra })
const read = (value: State) => {
  const { files, checks } = turnDelivery(terminalDelivery(value).view, '/repo')
  return [files.map(({ path }) => path), checks.map(({ status }) => status)]
}

describe('终端聊天的本轮范围', () => {
  it('只统计最近一次提问之后的内容，引导和问题回答不另起一轮', () => {
    const items = [user('old'), edit('old.ts'), user('new'), edit('a.ts'), user('steer', { steering: 'currentTurn' }), edit('b.ts'),
      user('answer', { answeredQuestions: [{ question: 'q', answer: 'a', questionItemId: 'q:0' }] }), command('c', 'completed', 0)]
    expect(read(state(items))).toEqual([['/repo/b.ts', '/repo/a.ts'], ['passed']])
    expect(read(state(items, { working: true }))).toEqual([['/repo/b.ts', '/repo/a.ts'], ['passed']])
  })

  it('提问不在已加载记录内时，全部内容属于同一轮', () => {
    expect(read(state([edit('a.ts')]))).toEqual([['/repo/a.ts'], []])
    expect(read(state([]))).toEqual([[], []])
    expect(terminalDelivery(null).view.items).toEqual([])
  })

  it('新消息发出后立即清空上一轮，发送失败则保留', () => {
    const item = { kind: 'user' as const, id: 'sending', text: '继续' }
    const items = [user('old'), edit('old.ts')]
    expect(read(state(items, { submission: { item }, delivery: 'sending' }))).toEqual([[], []])
    expect(read(state(items, { submission: { item: { ...item, sendError: 'failed' } }, delivery: 'sending' }))).toEqual([['/repo/old.ts'], []])
  })
})

it('概览统计整个对话，新消息发出后不清空，已停下的旧命令不显示运行中', () => {
  const all = (value: State) => {
    const { files, checks } = createConversationDelivery()(terminalConversationDelivery(value).view, '/repo')
    return [files.map(({ path }) => path), checks.map(({ status }) => status)]
  }
  const items = [user('old'), edit('old.ts'), command('stale', 'inProgress'), command('c', 'completed', 0), user('new'), edit('a.ts')]
  expect(all(state(items))).toEqual([['/repo/a.ts', '/repo/old.ts'], ['passed']])
  expect(all(state(items, { working: true }))).toEqual([['/repo/a.ts', '/repo/old.ts'], ['passed']])
  expect(all(state(items, { submission: { item: { kind: 'user', id: 'sending', text: '继续' } }, delivery: 'sending' })))
    .toEqual([['/repo/a.ts', '/repo/old.ts'], ['passed']])
  expect(all(state([...items, command('now', 'inProgress')], { working: true }))[1]).toEqual(['running'])
  expect(all(state([edit('a.ts')]))).toEqual([['/repo/a.ts'], []])
  expect(terminalConversationDelivery(null).view.items).toEqual([])
})

it('命令改动的文件与编辑工具合并，同一文件只列一次', () => {
  const shell: ItemView = { kind: 'command', id: 'sed', command: 'sed -i s/a/b/ a.ts', output: '', status: 'completed', exitCode: 0,
    fileChanges: [{ path: '/repo/a.ts', kind: 'update', diff: '+b' }, { path: '/repo/new.ts', kind: 'add' }] }
  expect(read(state([user('ask'), edit('a.ts'), shell]))).toEqual([['/repo/a.ts', '/repo/new.ts'], []])
})

it('没有结果的命令只在工作时显示运行中，没有退出码的完成不算通过', () => {
  const items = [user('ask'), command('a', 'inProgress')]
  expect(read(state(items, { working: true }))[1]).toEqual(['running'])
  expect(read(state(items))[1]).toEqual([])
  expect(read(state([user('ask'), command('a', 'completed')]))[1]).toEqual([])
})

it('仅当本轮以 API 错误结束且已停下时报告失败', () => {
  const error: ItemView = { kind: 'notice', id: 'error', text: 'API Error: 500', tone: 'error', persistent: true }
  expect(terminalDelivery(state([user('ask'), error])).error).toEqual({ id: 'error', text: 'API Error: 500' })
  expect(terminalDelivery(state([user('ask'), error], { working: true })).error).toBeUndefined()
  expect(terminalDelivery(state([user('ask'), error, edit('a.ts')])).error).toBeUndefined()
  expect(terminalDelivery(state([error, user('ask')])).error).toBeUndefined()
})

it('回顾不遮住 API 错误或进入结果摘要', () => {
  const result = terminalDelivery(state([{ kind: 'notice', id: 'e', text: '失败', tone: 'error' },
    { kind: 'notice', id: 'r', text: '回顾', recap: true }]))
  expect(result.error?.id).toBe('e')
  expect(result.view.items).toHaveLength(1)
})
