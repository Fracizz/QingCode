import { expect, it } from 'vitest'
import { QuotaActivity } from './quotaActivity'

it('Pi 上报轮次活动，重新接入时保留目标机计算的空闲时长', () => {
  let now = 0
  const activity = new QuotaActivity(() => now)
  expect(activity.observe('pi', 'turn/started', { activeTurns: 1 })).toMatchObject({
    payload: { agent: 'pi', active: true, attached: false },
  })
  activity.observe('pi', 'turn/completed', { activeTurns: 0 })
  now += 60_000
  expect(activity.snapshot('pi', { activeTurns: 0 }, true)).toMatchObject({
    payload: { agent: 'pi', active: false, idleForMs: 60_000, attached: true },
  })
})
