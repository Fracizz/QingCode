import { expect, it } from 'vitest'
import { createChatNotifications } from './chatNotifications'

const event = (status: string, id = 't1') => ({
  targetId: 'local', seq: 8,
  msg: { method: 'turn/completed', params: { threadId: 'side', turn: { id, status, error: 'private error' } } },
})

it.each(['codex', 'claude', 'pi'])('%s 只提醒实时结束，按电脑、目标、会话和轮次去重', (agent) => {
  const { agentEvent } = createChatNotifications()
  const completed = { ...event('completed'), agent }
  expect(agentEvent('pc', { ...completed, replay: true })).toBeNull()
  expect(agentEvent('pc', { ...completed, seq: null })).toBeNull()
  expect(agentEvent('pc', event('interrupted'))).toBeNull()
  expect(agentEvent('pc', completed)).toContain('本轮对话已完成')
  expect(agentEvent('pc', { ...completed, seq: 9 })).toBeNull()
  expect(agentEvent('pc2', completed)).toContain('本轮对话已完成')
  expect(agentEvent('pc', { ...completed, targetId: 'remote' })).toContain('本轮对话已完成')
  expect(agentEvent('pc2', event('failed', 't2'))).toBe('Codex · 本轮对话执行失败')
})

it.each([
  ['item/commandExecution/requestApproval', '等待审批'],
  ['item/fileChange/requestApproval', '等待审批'],
  ['item/permissions/requestApproval', '等待审批'],
  ['execCommandApproval', '等待审批'],
  ['applyPatchApproval', '等待审批'],
  ['item/tool/requestUserInput', '等待回答'],
  ['mcpServer/elicitation/request', '等待审批'],
])('仅对有效的 %s 请求提醒一次，且不暴露正文', (method, text) => {
  const { agentEvent } = createChatNotifications()
  const msg = { method, params: { conversationId: 'thread', command: 'private command' } }
  const frame = { targetId: 'host', agent: 'claude', seq: 1, msg: { ...msg, id: 0 } }
  expect(agentEvent('', { ...frame, msg })).toBeNull()
  expect(agentEvent('', { ...frame, replay: true })).toBeNull()
  expect(agentEvent('', frame)).toBe(`Claude · ${text}`)
  expect(agentEvent('', frame)).toBeNull()
  expect(agentEvent('', { ...frame, msg: { ...msg, id: 2 } })).toBeTruthy()
})

it('终端活动只提醒状态变化，下一轮可以再次提醒', () => {
  const { terminalEvent } = createChatNotifications()
  const emit = (state: string, kind?: string) => terminalEvent('', 'local', {
    termId: 'term', status: { state, kind, source: 'hook', msg: 'private' },
  })
  expect(emit('idle')).toBeNull()
  expect(emit('working')).toBeNull()
  expect(emit('blocked', 'permission')).toBe('终端 · 等待审批')
  expect(emit('blocked', 'permission')).toBeNull()
  expect(emit('blocked', 'question')).toBe('终端 · 等待回答')
  expect(emit('done')).toBe('终端 · 本轮对话已完成')
  expect(emit('done')).toBeNull()
  expect(emit('working')).toBeNull()
  expect(emit('done')).toBeTruthy()
})

it('Codex 异步提问、pi 扩展提问与 MCP 表单按能力提醒，普通消息不提醒', () => {
  const { agentEvent } = createChatNotifications()
  const emit = (agent: string, method: string, extra: object) => agentEvent('', {
    targetId: 'local', agent, seq: 1, msg: { method, id: 1, params: { threadId: 'chat', ...extra } },
  })
  const item = { type: 'agentMessage', id: 'item' }
  expect(emit('codex', 'item/completed', { item })).toBeNull()
  const question = { item: { ...item, questions: [{ title: 'private' }] } }
  expect(emit('codex', 'item/completed', question)).toBe('Codex · 等待回答')
  expect(emit('pi', 'item/completed', question)).toBeNull()
  expect(emit('pi', 'item/tool/requestUserInput', {})).toBe('Pi · 等待回答')
  expect(emit('pi', 'item/fileChange/requestApproval', {})).toBeNull()
  expect(emit('claude', 'mcpServer/elicitation/request', {
    requestedSchema: { properties: { name: { type: 'string' } } },
  })).toBe('Claude · 等待回答')
})
