import { expect, it } from 'vitest'
import type { ServerNotification } from './codex-types'
import { applyNotification, emptyState } from './conversation'
import { groupTurns } from './turnGroups'
import { inputSpeedLabel, outputSpeedLabel, parseTokenSpeed, tokenSpeedDetails } from './tokenSpeed'

const speed = { firstMs: 500, input: 1600, cached: 1000, output: 180, generationMs: 2000, samples: 2 }

it('按总采样时间计算输出，首请求排除缓存命中和不可用读数', () => {
  expect(outputSpeedLabel(speed)).toBe('平均输出 ≈90.0 tok/s')
  expect(inputSpeedLabel(speed)).toBe('首请求输入 ≈1.2k tok/s')
  expect(inputSpeedLabel({ ...speed, firstMs: 0 })).toBeUndefined()
  expect(inputSpeedLabel({ ...speed, cached: 1600 })).toBeUndefined()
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
