import { describe, expect, it } from 'vitest'
import type { ItemView, TurnMeta } from './conversation'
import { formatStepDuration } from './stepTiming'
import { groupTurns } from './turnGroups'

const user = (id: string, steering?: 'currentTurn'): ItemView => ({ kind: 'user', id, text: id, sentAt: 10_000, ...(steering ? { steering } : {}) })
const reply = (id: string, completedAtMs?: number): ItemView => (
  { kind: 'agent', id, text: id, streaming: false, ...(completedAtMs ? { completedAtMs } : {}) })
const command = (id: string, startedAtMs?: number, completedAtMs?: number): ItemView => (
  { kind: 'command', id, command: 'ls', output: '', status: 'completed', ...(startedAtMs ? { startedAtMs } : {}), ...(completedAtMs ? { completedAtMs } : {}) })
const agent: ItemView = { kind: 'subagent', id: 's', title: '', status: '', detail: '', toolCall: true, startedAtMs: 11_000, completedAtMs: 13_000 }
const turn = (items: readonly ItemView[]): TurnMeta => (
  { id: 't', outcome: 'completed', startedAtMs: 10_000, durationMs: 5000, itemIds: items.map(({ id }) => id) })
const works = (items: readonly ItemView[], turns?: readonly TurnMeta[], estimateDurationFromMessages = false) =>
  groupTurns(items, turns, false, { estimateDurationFromMessages }).flatMap((entry) => entry.kind === 'work' ? [entry] : [])

describe('工作摘要的用时去向', () => {
  it('步骤计时齐全时提供，不在时间线里的子代理也计入', () => {
    const items = [user('u'), command('c', 12_000, 14_000), agent, reply('a')]
    expect(works(items, [turn(items)])[0]).toMatchObject({ durationMs: 5000, time: { thinking: 2000, command: 2000, tool: 0, subagent: 1000 } })
  })

  it('缺计时、缺整轮用时、开头没加载或被引导切开时不提供', () => {
    const untimed = [user('u'), command('c'), reply('a')]
    const timed = [user('u'), command('c', 12_000, 14_000), reply('a')]
    const steered = [user('u'), command('c', 11_000, 12_000), user('more', 'currentTurn'), command('d', 12_000, 14_000), reply('a')]
    for (const found of [works(untimed, [turn(untimed)]), works(timed), works(timed.slice(1), [turn(timed)]), works(steered, [turn(steered)])]) {
      expect(found.length).toBeGreaterThan(0)
      for (const work of found) expect(work).not.toHaveProperty('time')
    }
  })

  it('按消息时间估算时，被引导切开的步骤合并到最后一个摘要', () => {
    const items = [user('u'), command('c', 11_000, 12_000), user('more', 'currentTurn'), command('d', 12_000, 14_000), reply('a', 15_000)]
    const [first, last] = works(items, undefined, true)
    expect(first).not.toHaveProperty('time')
    expect(last).toMatchObject({ durationMs: 5000, time: { thinking: 2000, command: 3000 } })
    // 后一段只有正文时，归到前一个摘要。
    expect(works([...items.slice(0, 3), reply('a', 15_000)], undefined, true))
      .toMatchObject([{ durationMs: 5000, time: { thinking: 4000, command: 1000 } }])
  })
})

it('单步用时在一秒、十秒处换单位', () => {
  expect([0, 999, 1000, 1049, 9949, 9950, 59_499, 60_000].map(formatStepDuration))
    .toEqual(['0ms', '999ms', '1.0s', '1.0s', '9.9s', '10s', '59s', '1m 0s'])
})
