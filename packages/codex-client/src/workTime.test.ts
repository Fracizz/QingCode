import { describe, expect, it } from 'vitest'
import type { ItemView } from './conversationState'
import type { StepTiming } from './stepTiming'
import { workTime, workTimeline } from './workTime'

const span = (startedAtMs: number, completedAtMs: number): StepTiming => ({ startedAtMs, completedAtMs })
const command = (timing: StepTiming, status = 'completed'): ItemView => ({ kind: 'command', id: 'c', command: 'ls', output: '', status, ...timing })
const tool = (timing: StepTiming, summary = 'Read'): ItemView => (
  { kind: 'other', id: 't', type: 'dynamicToolCall', summary, toolDetails: { name: summary, result: '' }, ...timing })
const agent = (timing: StepTiming): ItemView => ({ kind: 'subagent', id: 's', title: '', status: '', detail: '', toolCall: true, ...timing })

describe('本轮用时拆分', () => {
  it('并行重叠按命令、其他工具、子代理的顺序只算一次，各项相加等于整轮用时', () => {
    const time = workTime([agent(span(1000, 9000)), tool(span(2000, 5000)), command(span(4000, 6000)), command(span(4500, 5500))], 10_000)!
    expect(time).toEqual({ thinking: 2000, command: 2000, tool: 2000, subagent: 4000 })
    expect(time.thinking + time.command + time.tool + time.subagent).toBe(10_000)
  })

  it('只算落在本轮里的部分', () => {
    const turn = { startMs: 1000, endMs: 5000 }
    expect(workTime([agent(span(3000, 60_000)), command(span(500, 2000)), tool(span(7000, 8000))], 4000, turn))
      .toEqual({ thinking: 1000, command: 1000, tool: 0, subagent: 2000 })
  })

  it('只有时长没有时刻的步骤直接累加，总和不超过整轮', () => {
    expect(workTime([command({ durationMs: 300 }), command({ durationMs: 200 }), tool({ completedAtMs: 900, durationMs: 100 })], 1000))
      .toEqual({ thinking: 400, command: 500, tool: 100, subagent: 0 })
    expect(workTime([command({ durationMs: 900 }), tool({ durationMs: 900 })], 1000)).toEqual({ thinking: 0, command: 900, tool: 100, subagent: 0 })
  })

  it('有工具步骤缺计时、没有计时步骤或没有整轮用时，不返回结果', () => {
    const done = command(span(1, 100))
    for (const missing of [command({ startedAtMs: 1 }), tool({}), agent({})]) expect(workTime([done, missing], 1000)).toBeUndefined()
    expect(workTime([], 1000)).toBeUndefined()
    expect(workTime([done], null)).toBeUndefined()
    expect(workTime([done], 0)).toBeUndefined()
  })

  it('等用户的工具、被拒绝的命令、计划、状态条目和没有详情的条目缺计时也不影响', () => {
    const ignored: ItemView[] = [
      tool(span(1, 900), 'AskUserQuestion'), tool({}, 'ExitPlanMode'), command({}, 'declined'),
      { kind: 'other', id: 'p', type: 'dynamicToolCall', summary: '', plan: '' },
      { kind: 'other', id: 'x', type: 'contextCompaction', summary: '' },
      { kind: 'subagent', id: 'e', title: '', status: '', detail: '' },
      { kind: 'fileChange', id: 'f', changes: [], status: 'completed' },
    ]
    expect(workTime([...ignored, command(span(100, 300))], 1000)).toEqual({ thinking: 800, command: 200, tool: 0, subagent: 0 })
    expect(workTime(ignored, 1000)).toBeUndefined()
  })

  it('没有详情的委派工具也算子代理', () => {
    expect(workTime([tool(span(0, 200), 'Agent'), tool(span(200, 300), 'Task'), tool(span(300, 400))], 1000))
      .toEqual({ thinking: 600, command: 0, tool: 100, subagent: 300 })
  })

  it('任一步骤含审批等待时带上说明', () => {
    expect(workTime([command(span(1, 2)), tool({ ...span(2, 3), includesApproval: true })], 10)).toMatchObject({ includesApproval: true })
    expect(workTime([command(span(1, 2))], 10)).not.toHaveProperty('includesApproval')
  })
})

describe('步骤时间线', () => {
  const turn = { startMs: 1000, endMs: 11_000 }

  it('按开始时间排列，从本轮开始计时，并行的步骤保留重叠', () => {
    const timeline = workTimeline([command(span(4000, 6000)), agent(span(2000, 9000))], turn)!
    expect(timeline.totalMs).toBe(10_000)
    expect(timeline.steps.map(({ kind, startMs, endMs }) => [kind, startMs, endMs])).toEqual([['subagent', 1000, 8000], ['command', 3000, 5000]])
  })

  it('没有轮次时间时以首尾步骤为范围，只画落在本轮里的部分', () => {
    expect(workTimeline([command(span(4000, 6000)), tool(span(6000, 9000))])).toMatchObject({ totalMs: 5000, steps: [{ startMs: 0 }, { endMs: 5000 }] })
    expect(workTimeline([command(span(500, 2000)), agent(span(3000, 60_000)), tool(span(20_000, 30_000))], turn))
      .toMatchObject({ totalMs: 10_000, steps: [{ startMs: 0, endMs: 1000 }, { startMs: 2000, endMs: 10_000 }] })
  })

  it('少于两步或不知道何时开始时不返回', () => {
    expect(workTimeline([command(span(1, 2))], turn)).toBeUndefined()
    expect(workTimeline([command(span(2000, 3000)), tool({ durationMs: 10 })], turn)).toBeUndefined()
    expect(workTimeline([command(span(2000, 3000)), tool({})], turn)).toBeUndefined()
  })
})
