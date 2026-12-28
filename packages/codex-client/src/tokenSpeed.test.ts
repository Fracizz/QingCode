import { expect, it } from 'vitest'
import type { ServerNotification } from './codex-types'
import { applyNotification, emptyState } from './conversation'
import { groupTurns } from './turnGroups'
import { contextSpeed, outputSpeedLabel, parseTokenSpeed, tokenSpeedDetails } from './tokenSpeed'
import type { ThreadView } from './conversationState'

const speed = { firstMs: 500, input: 1600, cached: 1000, output: 180, generationMs: 2000, samples: 2 }

it('对话用量跟随当前轮次，暂停和结束时去掉实时读数，新一轮不沿用旧速度', () => {
  const sample = { ...speed, liveRate: 43.3 }
  const thread: ThreadView = {
    id: 't', items: [], pendingApprovals: [], status: 'running', activeTurnId: 'a',
    turns: [{ id: 'a', itemIds: [], startedAtMs: null, durationMs: null, tokenSpeed: sample }],
  }
  expect(contextSpeed(thread)).toMatchObject({ title: '实时输出', value: '≈43 tok/s', active: true })
  expect(tokenSpeedDetails(sample)).toContainEqual({ label: '平均输出速度', value: '≈90 tok/s' })
  for (const activity of ['pending', 'input'] as const) {
    expect(contextSpeed({ ...thread, activity })).toMatchObject({ title: '本轮平均输出', value: '≈90 tok/s', active: false })
  }
  expect(contextSpeed({ ...thread, activeTurnId: 'b' })).toBeUndefined()
  const done = contextSpeed({ ...thread, status: 'idle', activeTurnId: null })
  expect(done).toMatchObject({ title: '最近一轮平均输出', value: '≈90 tok/s', active: false })
  expect(contextSpeed({ ...thread, turns: [] })).toBeUndefined()
})

it('按总采样时间计算输出，10 以上取整，不显示输入吞吐量', () => {
  expect(outputSpeedLabel(speed)).toBe('平均输出 ≈90 tok/s')
  expect([0.05, 3, 4.26, 9.96, 36.3, 999.7, 1234].map(liveRate => outputSpeedLabel({ liveRate }, true)))
    .toEqual(['<0.1 tok/s', '≈3 tok/s', '≈4.3 tok/s', '≈10 tok/s', '≈36 tok/s', '≈1.0k tok/s', '≈1.2k tok/s'])
  expect(tokenSpeedDetails(speed).map(({ label }) => label)).toEqual(
    ['首个 Token 等待', '首请求输入', '缓存命中率', '平均输出速度', '计入的输出', '采样时长', '采样段数'])
  expect(parseTokenSpeed({ liveRate: Infinity, firstMs: -1, input: '3' })).toBeUndefined()
  expect(tokenSpeedDetails(speed)).toContainEqual({ label: '缓存命中率', value: '62.5%' })
})

it('纯回复也显示速度，旧版目标不增行，迟到的通知不会覆盖最终速度', () => {
  let state = emptyState()
  const send = (method: string, params: object) => {
    state = applyNotification(state, { method, params: { threadId: 't', ...params } } as ServerNotification)
  }
  send('turn/started', { turn: { id: 'a', status: 'inProgress', items: [] } })
  const update = (turnId: string) => send('qingcode/tokenSpeed/updated', { turnId, tokenSpeed: { liveRate: 123 } })
  update('other')
  expect(state.threads.t?.turns?.[0]?.tokenSpeed).toBeUndefined()
  update('a')
  expect(state.threads.t?.turns?.[0]?.tokenSpeed?.liveRate).toBe(123)
  send('turn/completed', { turn: { id: 'a', status: 'completed', durationMs: 3000, tokenSpeed: speed,
    items: [{ type: 'agentMessage', id: 'answer', text: 'ok' }] } })
  update('a')
  const { items, turns } = state.threads.t!
  expect(groupTurns(items, turns, false)).toMatchObject([{ kind: 'work', tokenSpeed: speed, entries: [] }, { kind: 'item' }])
  expect(groupTurns(items, undefined, false)).toHaveLength(1)
})
