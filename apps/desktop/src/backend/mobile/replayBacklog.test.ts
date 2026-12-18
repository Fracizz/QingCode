import { expect, it } from 'vitest'
import { ReplayBacklog, type ReplayEvent } from './replayBacklog'

const item = (method: string, id: string, extra: Record<string, unknown> = {}) =>
  ({ method: `item/${method}`, params: { threadId: 't', turnId: 'r', itemId: id, ...extra } })
const seqs = (backlog: ReplayBacklog) => [...backlog.events()].map(({ seq }) => seq)

it('积压不大时原样保留每条事件', () => {
  const backlog = new ReplayBacklog()
  const events: ReplayEvent[] = [
    { seq: 1, msg: item('started', 'a') }, { seq: 2, msg: item('agentMessage/delta', 'a', { delta: '你好' }) },
    { seq: 3, msg: item('completed', 'a') },
  ]
  for (const event of events) backlog.push(event)
  expect(backlog.compacted).toBe(false)
  expect([...backlog.events()]).toEqual(events)
})

it('超出预算后省略已结束的条目，保留轮次、审批、最新状态和仍在输出的条目', () => {
  const backlog = new ReplayBacklog(2_000)
  const usage = (total: number) => ({ method: 'thread/tokenUsage/updated', params: { threadId: 't', total } })
  const approval = { id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 't', itemId: 'old-request' } }
  const messages: unknown[] = [
    item('agentMessage/delta', 'before', { delta: '断线前开始' }), // 1
    item('completed', 'before', { item: { id: 'before', text: '完整回复' } }), // 2
    { method: 'turn/completed', params: { threadId: 't', turn: { id: 'r0' } } }, // 3
    { method: 'turn/started', params: { threadId: 't', turn: { id: 'r' } } }, // 4
    usage(1), // 5
    item('started', 'done'), // 6
    item('commandExecution/outputDelta', 'done', { delta: 'x'.repeat(4_000) }), // 7
    item('completed', 'done', { item: { id: 'done', aggregatedOutput: 'x'.repeat(4_000) } }), // 8
    usage(2), // 9
    item('started', 'live'), // 10
    item('agentMessage/delta', 'live', { delta: '还在输出' }), // 11
  ]
  messages.forEach((msg, index) => backlog.push({ seq: index + 10, msg }))
  // 游标之前的未决审批由末页补发。
  backlog.push({ seq: 2, msg: approval })
  expect(backlog.compacted).toBe(true)
  expect(seqs(backlog)).toEqual([11, 12, 13, 18, 19, 20, 2])
})
