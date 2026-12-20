import { describe, expect, it } from 'vitest'
import { ACTIVITY_IDLE_AFTER_MS, TerminalActivity } from './activity'

/** 每 100ms 输出一次，模拟 CLI 工作时的转圈刷新。 */
function spin(activity: TerminalActivity, from: number, to: number): (boolean | null)[] {
  const changes: (boolean | null)[] = []
  for (let now = from; now <= to; now += 100) {
    const change = activity.output(now)
    if (change !== null) changes.push(change)
  }
  return changes
}

describe('TerminalActivity', () => {
  it('持续输出后判定运行中，静默后转为空闲', () => {
    const activity = new TerminalActivity()
    expect(spin(activity, 0, 1000)).toEqual([])
    expect(spin(activity, 1100, 2000)).toEqual([true])
    expect(activity.tick(2000 + ACTIVITY_IDLE_AFTER_MS - 1)).toBeNull()
    expect(activity.tick(2000 + ACTIVITY_IDLE_AFTER_MS)).toBe(false)
    expect(activity.busy).toBe(false)
  })

  it('一次性重绘不算运行', () => {
    const activity = new TerminalActivity()
    expect(activity.output(0)).toBeNull()
    expect(activity.output(50)).toBeNull()
    // 间隔太长，重新计算连续输出
    expect(activity.output(2000)).toBeNull()
    expect(activity.output(2100)).toBeNull()
    expect(activity.busy).toBe(false)
  })

  it('运行途中连续输入或改尺寸不会误判为空闲', () => {
    const activity = new TerminalActivity()
    spin(activity, 0, 2000)
    for (let now = 2100; now <= 7000; now += 100) {
      activity.input(now)
      activity.output(now + 20)
      expect(activity.tick(now + 50)).toBeNull()
    }
    expect(activity.tick(7020 + ACTIVITY_IDLE_AFTER_MS)).toBe(false)
  })

  it('用户输入的回显不计为运行', () => {
    const activity = new TerminalActivity()
    for (let now = 0; now <= 3000; now += 200) {
      activity.input(now)
      expect(activity.output(now + 20)).toBeNull()
    }
    expect(activity.busy).toBe(false)
  })
})
