import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { UNFINISHED_TURN_MESSAGE } from '@qn/protocol'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { stoppedMidway } from './pi/history'
import { markUnfinishedHistory, UnfinishedTurns } from './unfinishedTurns'

let dir = ''
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-unfinished-')) })
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

const open = (now?: () => number) => new UnfinishedTurns(dir, () => undefined, now)
const start = (store: UnfinishedTurns, threadId: string, turnId = 'live') =>
  store.observe('claude', { method: 'turn/started', params: { threadId, turn: { id: turnId } } })
const complete = (store: UnfinishedTurns, threadId: string, turnId = 'live') =>
  store.observe('claude', { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })

it('重启后只报告没有结束的轮次，并且只报告一次', () => {
  const store = open()
  for (const id of ['done', 'stopped', 'crashed']) start(store, id)
  complete(store, 'done')
  store.forget('claude', 'stopped')
  store.observe('claude', { method: 'item/completed', params: { threadId: 'crashed', turnId: 'live', item: { id: 'user-1' } } })

  const next = open()
  expect(next.lose()).toMatchObject([{ agent: 'claude', threadId: 'crashed', itemIds: ['user-1'] }])
  expect(next.lost('claude', 'crashed')).toBeDefined()
  expect(next.lost('codex', 'crashed')).toBeUndefined()
  const again = open()
  expect(again.lose()).toEqual([])
  expect(again.lost('claude', 'crashed')).toBeDefined()

  // 用户继续后，上一轮的提示消失，新一轮正常结束不留记录。
  start(again, 'crashed', 'next')
  expect(again.lost('claude', 'crashed')).toBeUndefined()
  complete(again, 'crashed', 'live')
  expect(open().lose()).toHaveLength(1)
})

it('不记录临时侧聊和子 Agent 会话，过期记录自动丢弃', () => {
  const store = open(() => 1)
  store.observe('codex', { method: 'thread/started', params: { thread: { id: 'side', ephemeral: true } } })
  store.observe('codex', { method: 'thread/started', params: { thread: { id: 'child', parentThreadId: 'main' } } })
  for (const threadId of ['side', 'child']) store.observe('codex', { method: 'turn/started', params: { threadId, turn: { id: 't' } } })
  expect(store.lose()).toEqual([])
  start(store, 'old')
  expect(open(() => 40 * 24 * 60 * 60_000).lose()).toEqual([])
})

it('单个 Agent 退出不影响其他 Agent', () => {
  const store = open()
  start(store, 'a')
  store.observe('pi', { method: 'turn/started', params: { threadId: 'b', turn: { id: 't' } } })
  expect(store.lose('pi')).toMatchObject([{ agent: 'pi', threadId: 'b' }])
  store.forget('claude')
  expect(store.lose()).toEqual([])
})

it('按条目或轮次 ID 把历史标为中断，其余轮次和已有失败原因不变', () => {
  const store = open()
  start(store, 'thread')
  store.observe('claude', { method: 'item/started', params: { threadId: 'thread', item: { id: 'user-2' } } })
  store.lose()
  const find = (id: string) => store.lost('claude', id)
  const first = { id: 'turn-0', status: 'completed', items: [{ id: 'user-1' }] }
  const second = { id: 'turn-1', status: 'completed', error: null, items: [{ id: 'user-2' }, { id: 'tool', status: 'inProgress' }] }
  const marked = { status: 'interrupted', error: { message: UNFINISHED_TURN_MESSAGE }, items: [{ id: 'user-2' }, { id: 'tool', status: 'failed' }] }
  expect(markUnfinishedHistory({ data: [second, first] }, 'thread', find)).toMatchObject({ data: [marked, first] })
  expect(markUnfinishedHistory({ thread: { id: 'thread', turns: [first, second] } }, undefined, find))
    .toMatchObject({ thread: { turns: [first, marked] } })
  expect(markUnfinishedHistory({ data: [{ id: 'live', status: 'interrupted', items: [] }] }, 'thread', find))
    .toMatchObject({ data: [{ error: { message: UNFINISHED_TURN_MESSAGE } }] })
  const failed = { data: [{ ...second, status: 'failed' }] }
  expect(markUnfinishedHistory(failed, 'thread', find)).toEqual(failed)
  const other = { data: [second] }
  expect(markUnfinishedHistory(other, 'other', find)).toBe(other)
})

it('pi 只在最后一条消息停在半途时算未完成', () => {
  expect(stoppedMidway([{ role: 'user' }])).toBe(true)
  expect(stoppedMidway([{ role: 'toolResult' }])).toBe(true)
  expect(stoppedMidway([{ role: 'assistant', stopReason: 'toolUse' }])).toBe(true)
  expect(stoppedMidway([{ role: 'assistant', stopReason: 'stop' }])).toBe(false)
  expect(stoppedMidway([])).toBe(false)
})
