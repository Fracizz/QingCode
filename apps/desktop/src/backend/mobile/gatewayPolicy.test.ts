import { expect, it } from 'vitest'
import { checkRpcWhitelist } from './gatewayPolicy'

it('手机对话目标与代码评审只转给 Codex，目标写入需声明用户来源', () => {
  const check = (agent: string, method: string, params?: object) =>
    checkRpcWhitelist('codex.send', { targetId: 'local', agent, msg: { id: 't', method, params } })
  expect(check('codex', 'thread/goal/get', { threadId: 't' }).ok).toBe(true)
  expect(check('codex', 'thread/goal/set', { threadId: 't', origin: 'user', objective: '跑完实现', tokenBudget: 5000 }).ok).toBe(true)
  expect(check('codex', 'thread/goal/clear', { threadId: 't', origin: 'automatic' }).ok).toBe(false)
  expect(check('codex', 'thread/goal/set', { threadId: 't', origin: 'user', status: 'complete' }).ok).toBe(false)
  expect(check('claude', 'thread/goal/get', { threadId: 't' }).ok).toBe(false)
  expect(check('pi', 'review/start', { threadId: 't', target: { type: 'uncommittedChanges' } }).ok).toBe(false)
  expect(check('codex', 'review/start', { threadId: 't', target: { type: 'baseBranch', branch: 'main' } }).ok).toBe(true)
  expect(check('codex', 'review/start', { threadId: 't', target: { type: 'baseBranch', branch: 'main', cwd: '/elsewhere' } }).ok).toBe(false)
})
