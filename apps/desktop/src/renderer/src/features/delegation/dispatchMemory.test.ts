import { expect, it } from 'vitest'
import { parseDispatchMemory } from './dispatchMemory'

it('解析上次派发配置，丢弃格式不对的条目', () => {
  const memory = parseDispatchMemory(JSON.stringify({
    picks: [{ targetId: 'a', agent: 'claude' }, { targetId: 1 }],
    models: { 'a:claude': { model: 'opus', effort: 'high' }, bad: 'x' },
    access: { 'a:claude': 'fullAccess', bad: 1 },
    mode: 'shared', route: 'direct',
  }))
  expect(memory).toEqual({
    picks: [{ targetId: 'a', agent: 'claude' }],
    models: { 'a:claude': { model: 'opus', effort: 'high' } },
    access: { 'a:claude': 'fullAccess' },
    mode: 'shared', route: 'direct',
  })
  expect(parseDispatchMemory('{')).toBeNull()
  expect(parseDispatchMemory(JSON.stringify({ picks: [], models: {}, access: {}, mode: 'x', route: 'direct' }))).toBeNull()
})
