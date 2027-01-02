import { describe, expect, it } from 'vitest'
import { applyThreadPrefs, archivedThreadSummaries, emptyThreadPrefs, isInactiveForArchive, mergePendingRows, parseThreadPrefs, recentThreads, toggleKey } from './threadPrefs'
import type { ThreadSummary } from './threads'

const thread = (id: string, updatedAt: number, agent: ThreadSummary['agent'] = 'codex'): ThreadSummary => ({
  id,
  title: id,
  preview: '',
  cwd: '/w',
  updatedAt,
  agent,
})

describe('applyThreadPrefs', () => {
  it('置顶排最前且按置顶时间倒序，其余保持原序', () => {
    const prefs = { ...emptyThreadPrefs(), pinned: { 'codex:c': 1, 'codex:b': 2 } }
    const out = applyThreadPrefs([thread('a', 3), thread('b', 2), thread('c', 1), thread('d', 0)], prefs)
    expect(out.map((t) => t.id)).toEqual(['b', 'c', 'a', 'd'])
  })

  it('过滤本地归档并套用本地名称', () => {
    const prefs = {
      ...emptyThreadPrefs(),
      hidden: { 'claude:x': true as const },
      names: { 'claude:y': '新名字' },
    }
    const out = applyThreadPrefs([thread('x', 2, 'claude'), thread('y', 1, 'claude')], prefs)
    expect(out).toHaveLength(1)
    expect(out[0]?.title).toBe('新名字')
  })

  it('没有偏好时原样返回', () => {
    expect(applyThreadPrefs([thread('a', 1)], undefined).map((t) => t.id)).toEqual(['a'])
  })

  it('恢复项目内的手动顺序，新对话沿用默认位置且普通对话排在置顶之后', () => {
    const prefs = parseThreadPrefs(JSON.stringify({ local: {
      pinned: { 'codex:pin': 1 },
      orderByProject: { project: ['claude:same', 'codex:same', 'codex:pin'], invalid: [0] },
    } })).local
    const rows = [thread('same', 3), thread('new', 4), thread('same', 2, 'claude'), thread('pin', 1)]
    expect(prefs?.orderByProject?.invalid).toBeUndefined()
    expect(applyThreadPrefs(rows, prefs, 'project').map(({ agent, id }) => `${agent}:${id}`))
      .toEqual(['codex:pin', 'codex:new', 'claude:same', 'codex:same'])
    expect(applyThreadPrefs(rows, prefs, 'other').map(({ agent, id }) => `${agent}:${id}`))
      .toEqual(['codex:pin', 'codex:same', 'codex:new', 'claude:same'])
  })
})

it('终端占位行默认排在普通分组最前，拖动后按手动顺序与会话混排', () => {
  const threads = [thread('pin', 1), thread('a', 3), thread('b', 2)]
  const prefs = { ...emptyThreadPrefs(), pinned: { 'codex:pin': 1 } }
  const keys = (order?: string[]) => mergePendingRows(threads, [{ key: 'term:new' }],
    { ...prefs, ...(order && { orderByProject: { project: order } }) }, 'project')
    .map((row) => 'key' in row ? row.key : `${row.agent}:${row.id}`)
  expect(keys()).toEqual(['codex:pin', 'term:new', 'codex:a', 'codex:b'])
  expect(keys(['codex:pin', 'codex:a', 'codex:b'])).toEqual(['codex:pin', 'term:new', 'codex:a', 'codex:b'])
  expect(keys(['codex:pin', 'codex:a', 'term:new', 'codex:b'])).toEqual(['codex:pin', 'codex:a', 'term:new', 'codex:b'])
})

it('读取侧聊挂着的持久分支，丢弃无效记录', () => {
  const prefs = parseThreadPrefs(JSON.stringify({ local: { sideBranches: { 'claude:parent': 'branch', 'pi:main': ['a', 'b', 'a', 2], 'pi:bad': 1, 'pi:empty': [' '] } } })).local
  expect(prefs?.sideBranches).toEqual({ 'claude:parent': ['branch'], 'pi:main': ['a', 'b'] })
  expect(parseThreadPrefs(JSON.stringify({ local: { sideBranches: { 'pi:bad': 1 } } })).local).not.toHaveProperty('sideBranches')
  const closed = parseThreadPrefs(JSON.stringify({ local: { closedSides: { 'codex:a': true, 'codex:b': false, 'codex:c': 1 } } })).local
  expect(closed?.closedSides).toEqual({ 'codex:a': true })
})

it('归档列表直接采用目标机返回的归档会话，并保留本地名称', () => {
  const prefs = parseThreadPrefs('{"local":{"names":{"claude:old":"旧项目"}}}').local
  expect(archivedThreadSummaries([
    thread('native', 3), thread('old', 2, 'claude'), thread('pi-archived', 1, 'pi'),
  ], prefs).map(({ title }) => title)).toEqual(['native', '旧项目', 'pi-archived'])
})

it('只归档有时间记录、未置顶、未恢复且已超过期限的空闲会话', () => {
  const prefs = {
    ...emptyThreadPrefs(),
    pinned: { 'codex:pinned': 1 },
    restoredAt: { 'codex:restored': 101 },
    hidden: { 'codex:hidden': true as const },
  }
  const candidates = [
    thread('at-cutoff', 100), thread('fresh', 101), thread('no-timestamp', 0),
    thread('pinned', 50), thread('restored', 50), thread('hidden', 50),
    { ...thread('running', 50), activity: 'running' as const },
    { ...thread('pending', 50), activity: 'pending' as const },
  ]
  expect(candidates.filter((item) => isInactiveForArchive(item, prefs, 100)).map(({ id }) => id)).toEqual(['at-cutoff'])
})

describe('recentThreads', () => {
  it('忽略置顶按更新时间倒序取前几条，跳过归档和无时间的对话', () => {
    const prefs = { ...emptyThreadPrefs(), pinned: { 'codex:old': 1 }, hidden: { 'codex:gone': true as const }, names: { 'codex:b': '改名' } }
    const out = recentThreads([thread('old', 1), thread('b', 5), thread('gone', 9), thread('c', 3), thread('none', 0), thread('d', 2)], prefs, 3)
    expect(out.map((t) => t.id)).toEqual(['b', 'c', 'd'])
    expect(out[0]?.title).toBe('改名')
  })
})

describe('parseThreadPrefs', () => {
  it('丢弃非法字段', () => {
    const parsed = parseThreadPrefs(
      JSON.stringify({ t1: { pinned: { a: 1, b: 'x' }, unread: { a: true, b: 1 }, names: { a: ' ' }, hidden: [], restoredAt: { a: 10, b: 'x' } } }),
    )
    expect(parsed.t1).toEqual({ pinned: { a: 1 }, unread: { a: true }, names: {}, hidden: {}, restoredAt: { a: 10 }, revisionTurns: {} })
  })

  it('恢复已保存的修订轮次', () => {
    const parsed = parseThreadPrefs('{"local":{"revisionTurns":{"codex:fork":"revised-turn","codex:invalid":false}}}')
    expect(parsed.local?.revisionTurns).toEqual({ 'codex:fork': 'revised-turn' })
  })

  it('恢复在终端里运行过的会话', () => {
    const parsed = parseThreadPrefs('{"local":{"terminal":{"claude:a":true,"claude:b":1}}}')
    expect(parsed.local?.terminal).toEqual({ 'claude:a': true })
  })

  it('损坏的 JSON 返回空', () => {
    expect(parseThreadPrefs('{')).toEqual({})
    expect(parseThreadPrefs(null)).toEqual({})
  })
})

describe('toggleKey', () => {
  it('undefined 删除键', () => {
    expect(toggleKey({ a: 1 }, 'a', undefined)).toEqual({})
    expect(toggleKey({}, 'a', 1)).toEqual({ a: 1 })
  })
})
