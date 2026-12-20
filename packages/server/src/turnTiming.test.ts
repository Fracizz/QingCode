import { expect, it } from 'vitest'
import { TurnTiming } from './turnTiming'

const note = (method: string, turn: object) => ({ method, params: { threadId: 't', turn } })
const running = (startedAt: number) => ({ id: 'a', status: 'inProgress', startedAt, durationMs: null })

it('运行中的快照沿用轮次开始时的时间，整份和分页读取一致，结束后不再改写', () => {
  const timing = new TurnTiming()
  const page = { data: [running(90), { id: 'other', status: 'inProgress', startedAt: 90 }] }
  expect(timing.history(page, 't')).toBe(page)
  timing.notification(note('turn/started', running(20)))
  timing.notification(note('turn/started', running(50)))
  expect(timing.history(page, 't')).toMatchObject({ data: [{ startedAt: 20 }, { startedAt: 90 }] })
  expect(timing.history(page, '另一个会话')).toEqual(page)
  expect(timing.history({ thread: { id: 't', turns: [running(90)] } })).toMatchObject({ thread: { turns: [{ startedAt: 20 }] } })
  timing.notification(note('turn/completed', { id: 'a', status: 'completed', durationMs: 7 }))
  expect(timing.history({ data: [{ id: 'a', status: 'completed', startedAt: null, durationMs: null }] }, 't'))
    .toMatchObject({ data: [{ startedAt: null, durationMs: 7 }] })
})
