import { expect, it } from 'vitest'
import { laterOptions } from './laterPresets'
import { laterAt, localLaterTime, threadTools, toolsKey } from './threadTools'

it('converts local times to absolute deadlines and omits past or invalid options', () => {
  const now = new Date(2026, 11, 31, 21).getTime()
  const next = new Date(2027, 0, 1, 9).getTime()
  expect(laterOptions(now).map((item) => item.at)).toEqual([now + 3600000, next])
  expect(localLaterTime('2027-01-01 09:00', now)).toBe(next)
  expect(localLaterTime('2027-02-29 09:00', now)).toBeUndefined()
  expect(localLaterTime('2026-12-31 20:00', now)).toBeUndefined()
})
it('ignores late replies and separates desktops and agents', () => {
  const key = toolsKey('one', 'local')
  const value = { instance: 'server', revision: 2, later: [{ agent: 'codex', threadId: 'id', at: 10 }] }
  threadTools.update(key, value)
  threadTools.update(key, { ...value, revision: 1, later: [] })
  expect(laterAt(threadTools.get()[key], { agent: 'codex', id: 'id' })).toBe(10)
  expect(laterAt(threadTools.get()[key], { agent: 'pi', id: 'id' })).toBeUndefined()
  expect(threadTools.get()[toolsKey('two', 'local')]).toBeUndefined()
  threadTools.update(key, { instance: 'restart', revision: 0, later: [] })
  expect(threadTools.get()[key]?.later).toEqual([])
})
