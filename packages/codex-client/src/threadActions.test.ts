import { expect, it } from 'vitest'
import { CodexRpc } from './rpc'
import { goalDraftChanges, reviewTarget, watchThreadGoal } from './threadActions'
import type { ThreadGoal } from './codex-types'

const current: ThreadGoal = {
  threadId: 't', objective: '补齐验收', status: 'active', tokenBudget: 2_000,
  tokensUsed: 130, timeUsedSeconds: 5, createdAt: 1, updatedAt: 2,
}

it('推送的新目标优先于尚未返回的快照，用户暂停与清除携带来源', async () => {
  const requests: { id: string; method: string; params: object }[] = []
  let receive: (message: unknown, sequence: number | null) => void = () => undefined
  const rpc = new CodexRpc({ send: (msg) => requests.push(msg as typeof requests[number]), onMessage: (listener) => {
    receive = listener
    return () => undefined
  } })
  const updates: (ThreadGoal | null)[] = []
  const errors: unknown[] = []
  const goal = watchThreadGoal(rpc, 't', (value) => updates.push(value), (error) => errors.push(error))
  const load = goal.load()
  receive({ method: 'thread/goal/updated', params: { threadId: 'other', goal: { ...current, objective: '其他对话' } } }, 3)
  receive({ method: 'thread/goal/updated', params: { threadId: 't', goal: current } }, 4)
  receive({ id: requests[0]?.id, result: { goal: null } }, null)
  await load
  expect(updates).toEqual([current])

  const pause = goal.update({ status: 'paused' })
  expect(requests[1]).toMatchObject({ method: 'thread/goal/set', params: { threadId: 't', status: 'paused', origin: 'user' } })
  const paused = { ...current, status: 'paused' }
  receive({ id: requests[1]?.id, result: { goal: paused } }, null)
  await pause
  const clear = goal.update(null)
  expect(requests[2]).toMatchObject({ method: 'thread/goal/clear', params: { threadId: 't', origin: 'user' } })
  receive({ method: 'thread/goal/cleared', params: { threadId: 't' } }, 5)
  receive({ id: requests[2]?.id, result: { cleared: true } }, null)
  await clear
  expect(updates).toEqual([current, paused, null])
  expect(errors).toEqual([])
  goal.dispose()
  receive({ method: 'thread/goal/updated', params: { threadId: 't', goal: current } }, 6)
  expect(updates).toHaveLength(3)
  rpc.dispose()
})

it('调整预算时保留现有目标用量，支持清空预算与选择四种评审范围', () => {
  expect(goalDraftChanges('补齐验收', '', current)).toEqual({ tokenBudget: null })
  expect(goalDraftChanges('补齐验收', '2e4', current)).toBeUndefined()
  expect(goalDraftChanges(' 带回归测试 ', '8000', current)).toEqual({ objective: '带回归测试', tokenBudget: 8000, status: 'active' })
  expect(reviewTarget('uncommittedChanges', '')).toEqual({ type: 'uncommittedChanges' })
  expect(reviewTarget('baseBranch', ' origin/main ')).toEqual({ type: 'baseBranch', branch: 'origin/main' })
  expect(reviewTarget('commit', 'abcd123')).toEqual({ type: 'commit', sha: 'abcd123', title: null })
  expect(reviewTarget('commit', 'no commit')).toBeUndefined()
  expect(reviewTarget('custom', '检查回归用例')).toEqual({ type: 'custom', instructions: '检查回归用例' })
})
