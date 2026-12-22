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
  expect(agentEvent('pc', completed)).toContain('已完成本轮任务')
  expect(agentEvent('pc', { ...completed, seq: 9 })).toBeNull()
  expect(agentEvent('pc2', completed)).toContain('已完成本轮任务')
  expect(agentEvent('pc', { ...completed, targetId: 'remote' })).toContain('已完成本轮任务')
  expect(agentEvent('pc2', event('failed', 't2'))).toBe('Codex 运行出错，本轮已停止')
})

it.each([
  ['item/commandExecution/requestApproval', '等待你审批'],
  ['item/fileChange/requestApproval', '等待你审批'],
  ['item/permissions/requestApproval', '等待你审批'],
  ['execCommandApproval', '等待你审批'],
  ['applyPatchApproval', '等待你审批'],
  ['item/tool/requestUserInput', '等待你回答'],
  ['mcpServer/elicitation/request', '等待你审批'],
])('仅对有效的 %s 请求提醒一次，且不暴露正文', (method, text) => {
  const { agentEvent } = createChatNotifications()
  const msg = { method, params: { conversationId: 'thread', command: 'private command' } }
  const frame = { targetId: 'host', agent: 'claude', seq: 1, msg: { ...msg, id: 0 } }
  expect(agentEvent('', { ...frame, msg })).toBeNull()
  expect(agentEvent('', { ...frame, replay: true })).toBeNull()
  expect(agentEvent('', frame)).toBe(`Claude ${text}`)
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
  expect(emit('blocked', 'permission')).toBe('终端 Agent 等待你审批')
  expect(emit('blocked', 'permission')).toBeNull()
  expect(emit('blocked', 'question')).toBe('终端 Agent 等待你回答')
  expect(emit('done')).toBe('终端 Agent 已完成本轮任务')
  expect(emit('done')).toBeNull()
  expect(emit('working')).toBeNull()
  expect(emit('done')).toBeTruthy()
})

it('终端重发旧的完成状态不提醒，列表校准后只提醒新变化并带上 Agent 名', () => {
  const { terminalEvent, syncTerminals } = createChatNotifications()
  const emit = (status: object, extra: object = {}) => terminalEvent('', 'local', { termId: 'term', status, ...extra })
  const agent = { kind: 'claude' as const }
  // 首次见到就是完成：切换视图、改队列或目录时的重发。
  expect(emit({ state: 'done' })).toBeNull()
  expect(emit({ state: 'done' })).toBeNull()
  // 离线期间完成，列表已反映，之后的重发不补提醒。
  syncTerminals('', 'local', [{ termId: 'term', status: { state: 'working' }, agent }])
  syncTerminals('', 'local', [{ termId: 'term', status: { state: 'done' } }])
  expect(emit({ state: 'done' })).toBeNull()
  // 切换思考强度等本地命令：运行中再回到旧的完成。
  expect(emit({ state: 'working' })).toBeNull()
  expect(emit({ state: 'done', repeat: true })).toBeNull()
  // 后台任务唤醒的一轮，标题可能先于 Stop 停下。
  expect(emit({ state: 'done' })).toBe('Claude 已完成本轮任务')
  // 启动前已在运行，列表给出基准后仍能提醒完成。
  syncTerminals('', 'local', [{ termId: 'other', status: { state: 'working' }, agent: { kind: 'codex' } }])
  expect(terminalEvent('', 'local', { termId: 'other', status: { state: 'error' } })).toBe('Codex 运行出错，本轮已停止')
  expect(emit({ state: 'blocked', kind: 'auth' }, { agent: { kind: 'pi' } })).toBe('Pi 需要登录')
  expect(emit({ state: 'blocked' })).toBe('Pi 需要你处理')
})

it('子代理结束不提醒，它的审批和主对话结束照常提醒', () => {
  const { agentEvent } = createChatNotifications()
  const started = (id: string, parentThreadId: string | null, replay = false) => agentEvent('pc', {
    targetId: 'local', seq: 1, ...(replay ? { replay } : {}), msg: { method: 'thread/started', params: { thread: { id, parentThreadId } } },
  })
  const completed = (threadId: string) => agentEvent('pc', {
    targetId: 'local', seq: 2, msg: { method: 'turn/completed', params: { threadId, turn: { id: `turn-${threadId}`, status: 'completed' } } },
  })
  started('main', null)
  started('child', 'main', true)
  expect(completed('child')).toBeNull()
  expect(agentEvent('pc', { targetId: 'local', seq: 3, msg: {
    method: 'item/commandExecution/requestApproval', id: 1, params: { threadId: 'child' },
  } })).toBe('Codex 等待你审批')
  expect(completed('main')).toBe('Codex 已完成本轮任务')
})

it('Codex 异步提问、pi 扩展提问与 MCP 表单按能力提醒，普通消息不提醒', () => {
  const { agentEvent } = createChatNotifications()
  const emit = (agent: string, method: string, extra: object) => agentEvent('', {
    targetId: 'local', agent, seq: 1, msg: { method, id: 1, params: { threadId: 'chat', ...extra } },
  })
  const item = { type: 'agentMessage', id: 'item' }
  expect(emit('codex', 'item/completed', { item })).toBeNull()
  const question = { item: { ...item, questions: [{ title: 'private' }] } }
  expect(emit('codex', 'item/completed', question)).toBe('Codex 等待你回答')
  expect(emit('pi', 'item/completed', question)).toBeNull()
  expect(emit('pi', 'item/tool/requestUserInput', {})).toBe('Pi 等待你回答')
  expect(emit('pi', 'item/fileChange/requestApproval', {})).toBeNull()
  expect(emit('claude', 'mcpServer/elicitation/request', {
    requestedSchema: { properties: { name: { type: 'string' } } },
  })).toBe('Claude 等待你回答')
})
