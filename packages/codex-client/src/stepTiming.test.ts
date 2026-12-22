import { describe, expect, it } from 'vitest'
import type { ItemView } from './conversationState'
import { itemDurationMs, withStepTiming, type StepTiming } from './stepTiming'

const command = (timing: StepTiming = {}): ItemView => ({ kind: 'command', id: 'c', command: 'ls', output: '', status: 'completed', ...timing })

describe('步骤计时', () => {
  it('条目已有的计时优先，只从来源补上缺少的有效值', () => {
    expect(withStepTiming(command({ startedAtMs: 5 }), { startedAtMs: 1, completedAtMs: 9, durationMs: 0 }))
      .toMatchObject({ startedAtMs: 5, completedAtMs: 9, durationMs: 0 })
    const item = command()
    for (const source of [null, undefined, {}, { startedAtMs: 0, completedAtMs: '9', durationMs: null }, { durationMs: -1 }, { durationMs: NaN }]) {
      expect(withStepTiming(item, source)).toBe(item)
    }
    const file: ItemView = { kind: 'fileChange', id: 'f', changes: [], status: 'completed' }
    expect(withStepTiming(file, { startedAtMs: 1, completedAtMs: 2 })).toBe(file)
  })

  it('Agent 报告的用时优先于起止相减，缺少时刻或顺序颠倒时没有用时', () => {
    expect(itemDurationMs(command({ startedAtMs: 1000, completedAtMs: 9000, durationMs: 0 }))).toBe(0)
    expect(itemDurationMs(command({ startedAtMs: 1000, completedAtMs: 9000 }))).toBe(8000)
    for (const timing of [{}, { startedAtMs: 1 }, { completedAtMs: 1 }, { startedAtMs: 2, completedAtMs: 1 }]) {
      expect(itemDurationMs(command(timing))).toBeUndefined()
    }
  })

  it('等待用户的工具不计时', () => {
    const tool = (summary: string): ItemView => ({ kind: 'other', id: 't', type: 'dynamicToolCall', summary, durationMs: 5 })
    expect(['Read', 'ExitPlanMode', 'AskUserQuestion'].map((name) => itemDurationMs(tool(name)))).toEqual([5, undefined, undefined])
  })
})
