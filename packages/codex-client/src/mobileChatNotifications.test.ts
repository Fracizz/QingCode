import { expect, it } from 'vitest'
import { checkedAlertResponse, createMobileChatNotifications, type AlertTap } from './chatNotifications'
import { applyServerRequest, emptyState, type ThreadView } from './conversation'
import type { ServerRequest } from './codex-types'

const address = { desktopId: 'pc1', targetId: 'linux', agent: 'codex' as const, threadId: 'chat' }
const tap: AlertTap = { address, revision: '1', operation: 'accept' }
const request = { id: 4, method: 'item/commandExecution/requestApproval', params: {
  threadId: 'chat', turnId: 'turn', command: 'private', cwd: '/private/path',
} }
const turn = (status: string) => ({ method: 'turn/completed', params: { threadId: 'chat', turn: { id: 'turn', status } } })
const snapshot = { through: 10, requests: [10], completed: [], instance: 'process', running: ['chat'] }
const thread = (msg: unknown) => applyServerRequest(emptyState(), msg as ServerRequest).threads.chat!
const idle: ThreadView = { id: 'chat', status: 'idle', activeTurnId: null, items: [], pendingApprovals: [] }

function setup(enabled?: Parameters<typeof createMobileChatNotifications>[2]) {
  const events: Parameters<Parameters<typeof createMobileChatNotifications>[0]>[0][] = []
  let revision = 0
  const alerts = createMobileChatNotifications((entry) => events.push(entry), () => String(++revision), enabled)
  const emit = (msg: unknown, seq = 10, desktopId = 'pc1') => alerts.agentEvent(desktopId, { targetId: 'linux', seq, msg })
  const show = () => events.filter((entry) => entry.method === 'notifications.show')
  const cancel = () => events.filter((entry) => entry.method === 'notifications.cancel')
  const activity = () => events.filter((entry) => entry.method === 'notifications.activity').at(-1)?.params
  return { alerts, emit, show, cancel, activity, events }
}

it('两台电脑同名会话分别合并，处理后撤下，不把请求内容交给系统', () => {
  const { emit, events, show, cancel, activity } = setup()
  emit({ method: 'turn/started', params: { threadId: 'chat' } }, 8)
  expect(activity()).toMatchObject({ running: 1, pending: 0 })
  emit(request)
  emit(request)
  emit(request, 10, 'pc2')
  expect(show()).toHaveLength(2)
  expect(show()[0]?.params).toEqual({ category: 'action', body: 'Codex 等你审批', revision: '1', buttons: 'approval', address })
  expect(JSON.stringify(events)).not.toContain('private')
  expect(activity()).toMatchObject({ running: 0, pending: 2 })
  emit({ method: 'serverRequest/resolved', params: { requestId: 4 } }, 11)
  expect(cancel().map((entry) => entry.params)).toEqual([{ address }])
  expect(activity()).toMatchObject({ running: 1, pending: 1, address: { desktopId: 'pc2' } })
  emit(turn('failed'), 12)
  expect(show().at(-1)?.params).toEqual({ address, category: 'failed', revision: '3', body: 'Codex 对话出错了' })
  emit({ method: 'turn/started', params: { threadId: 'chat' } }, 13)
  expect(cancel()).toHaveLength(2)
})

it('旧按钮、重复点按、请求编号重用、内容变化、别处处理都不能审批', () => {
  const { alerts, emit } = setup()
  emit(request)
  emit({ ...request, id: 5 }, 11)
  expect(alerts.take(tap)).toBeUndefined()
  const next = { ...tap, revision: '2' }
  const action = alerts.take(next)
  expect(alerts.take(next)).toBeUndefined()
  const view = thread({ ...request, id: 5 })
  const current = { ...snapshot, through: 11, requests: [11] }
  expect(checkedAlertResponse(action, next, view, current)).toMatchObject({ kind: 'approval', id: 5, decision: 'accept', guard: { instance: 'process', seq: 11 } })
  expect(checkedAlertResponse(action, next, thread({ ...request, id: 5, params: { ...request.params, command: 'changed' } }), current)).toBeUndefined()
  expect(checkedAlertResponse(action, next, view, { ...current, requests: [] })).toBeUndefined()
  expect(checkedAlertResponse(action, { ...next, address: { ...address, desktopId: 'pc2' } }, view, current)).toBeUndefined()
  expect(checkedAlertResponse(action, next, idle, current)).toBeUndefined()
})

it('断线只撤销提交资格，旧快照不撤新通知，重连及手动打开后撤下', () => {
  const { alerts, emit, cancel } = setup()
  emit(request)
  alerts.disconnect('pc1')
  expect(alerts.take(tap)).toBeUndefined()
  alerts.reconcile('pc1', 'linux', 'codex', { ...snapshot, through: 9, requests: [] })
  expect(cancel()).toHaveLength(0)
  alerts.reconcile('pc1', 'linux', 'codex', { ...snapshot, through: 12, requests: [] })
  expect(cancel()).toHaveLength(1)
  emit({ ...request, id: 6 }, 13)
  alerts.attention('pc1', 'linux', [])
  expect(cancel()).toHaveLength(2)
  emit(turn('completed'), 14)
  alerts.opened(address)
  expect(cancel()).toHaveLength(3)
})

it('目标重启后序号重新计数，旧实例的完成提醒在取得新快照后撤下', () => {
  const { alerts, emit, cancel } = setup()
  alerts.reconcile('pc1', 'linux', 'codex', snapshot)
  emit(turn('completed'), 11)
  alerts.disconnect('pc1')
  expect(cancel()).toHaveLength(0)
  alerts.reconcile('pc1', 'linux', 'codex', { instance: 'new', through: 0, running: [], requests: [], completed: [] })
  expect(cancel()).toEqual([{ method: 'notifications.cancel', params: { address } }])
})

it.each([
  ['item/permissions/requestApproval', {}],
  ['item/commandExecution/requestApproval', { command: 'ExitPlanMode ...' }],
  ['item/commandExecution/requestApproval', { availableDecisions: ['acceptForSession'] }],
  ['item/fileChange/requestApproval', { grantRoot: '/tmp' }],
  ['item/tool/requestUserInput', { questions: [{ question: 'password', isSecret: true }] }],
  ['item/tool/requestUserInput', { questions: [{ question: 'which', options: [{ label: 'one' }] }] }],
  ['item/tool/requestUserInput', { questions: [{ question: 'one' }, { question: 'two' }] }],
] as const)('%s 需应用内确认时只提供打开 %#', (method, params) => {
  const { emit, show } = setup()
  emit({ ...request, method, params: { ...request.params, ...params } })
  expect(show()).toHaveLength(1)
  expect(show()[0]?.params.buttons).toBeUndefined()
})

it.each(['pi', 'claude', 'codex'] as const)('%s 单个自由输入问题允许回复，只能回复原题', (agent) => {
  const { alerts, show } = setup()
  const msg = { ...request, method: 'item/tool/requestUserInput', params: { ...request.params, questions: [{ id: 'q', question: 'private' }] } }
  alerts.agentEvent('pc1', { targetId: 'linux', agent, seq: 10, msg })
  expect(show()[0]?.params.buttons).toBe('reply')
  const reply = { ...tap, address: { ...address, agent }, operation: 'reply', text: ' yes ' } as const
  const action = alerts.take(reply)
  expect(checkedAlertResponse(action, reply, thread(msg), snapshot)).toMatchObject({ kind: 'input', id: 4, answers: { q: ['yes'] } })
  expect(checkedAlertResponse(action, { ...reply, text: ' ' }, thread(msg), snapshot)).toBeUndefined()
})

it('完成通知只回复仍处于同一完成状态的对话，排队有消息时转应用内处理', () => {
  const { alerts, emit } = setup()
  emit(turn('completed'))
  const reply = { ...tap, operation: 'reply', text: 'continue' } as const
  const action = alerts.take(reply)
  const current = { ...snapshot, running: [], requests: [], completed: [10] }
  expect(checkedAlertResponse(action, reply, idle, current)).toEqual({ kind: 'message', text: 'continue', steer: false })
  expect(checkedAlertResponse(action, reply, idle, current, [{ text: 'pending' }])).toBeUndefined()
  expect(checkedAlertResponse(action, reply, idle, { ...current, completed: [] })).toBeUndefined()
})

it('Claude 终端只直达原终端，列表校准不补发旧结果', () => {
  const { alerts, show, activity, cancel } = setup()
  const terminal = { termId: 'pty', agent: { kind: 'claude' as const, sessionId: 'claude-id' }, status: { state: 'working' } }
  alerts.syncTerminals('pc1', 'linux', [terminal], 'project')
  expect(activity()).toEqual({ running: 1, pending: 0 })
  alerts.terminal('pc1', 'linux', 'project', { termId: 'pty', status: { state: 'blocked', kind: 'question' } })
  expect(show().at(-1)?.params).toEqual({ category: 'question', body: 'Claude 等你回答', revision: '1', address: {
    desktopId: 'pc1', targetId: 'linux', termId: 'pty', threadId: 'claude-id', agent: 'claude', projectId: 'project',
  } })
  alerts.syncTerminals('pc1', 'linux', [{ ...terminal, status: { state: 'done' } }], 'project')
  expect(cancel()).toHaveLength(1)
  expect(show()).toHaveLength(1)
  expect(activity()).toEqual({ running: 0, pending: 0 })
})

it('Codex 非阻塞提问跨过本轮完成，不覆盖原题，目标核对到同一题仍待答才发送', () => {
  const { alerts, emit, show } = setup()
  const item = { id: 'item', type: 'agentMessage', questions: [{ title: 'private' }] }
  emit({ method: 'item/completed', params: { threadId: 'chat', item } })
  emit(turn('completed'), 11)
  expect(show()).toHaveLength(1)
  const reply = { ...tap, operation: 'reply', text: 'ok' } as const
  const action = alerts.take(reply)
  const view: ThreadView = { ...idle, items: [{ kind: 'agent', id: 'item', text: '', streaming: false, asyncQuestions: [action!.question!] }] }
  expect(checkedAlertResponse(action, reply, view, snapshot)).toBeUndefined()
  expect(checkedAlertResponse(action, reply, view, { ...snapshot, questionPending: true })).toMatchObject({ kind: 'message', steer: true })
})

it.each(['codex', 'claude', 'pi'])('%s 静音完成，按 Agent 能力提示失败、审批和提问，旧按钮不会保留', (agent) => {
  const { alerts, show, cancel } = setup((type) => type !== 'done')
  const emit = (seq: number, msg: unknown) => alerts.agentEvent('pc1', { targetId: 'linux', seq, agent, msg })
  emit(1, turn('failed'))
  emit(2, { ...request, method: 'item/tool/requestUserInput' })
  emit(3, request)
  emit(4, turn('completed'))
  expect(show().map((change) => change.params.category)).toEqual(agent === 'pi' ? ['failed', 'question'] : ['failed', 'question', 'action'])
  expect(cancel()).toHaveLength(1)
  const last = show().at(-1)!.params
  expect(alerts.take({ ...tap, address: last.address, revision: last.revision })).toBeUndefined()
})

it('审批静音后不再接受旧按钮，静音期间的请求仍能校准待处理计数', () => {
  const muted = new Set<string>()
  const { alerts, show, emit, activity } = setup((type) => !muted.has(type))
  emit(request)
  muted.add('action')
  expect(alerts.mute('action')).toEqual([address])
  expect(alerts.take(tap)).toBeUndefined()
  emit(request, 11, 'pc2')
  expect(show()).toHaveLength(1)
  expect(activity()?.pending).toBe(2)
  for (const pc of ['pc1', 'pc2']) emit({ method: 'serverRequest/resolved', params: { requestId: 4 } }, 12, pc)
  expect(activity()?.pending).toBe(0)
  muted.clear()
  emit(request, 13)
  expect(show()).toHaveLength(1)
  emit({ ...request, id: 5 }, 14)
  expect(show()).toHaveLength(2)
})

it('Claude 终端的登录、审批和其他阻塞共用开关，提问和失败独立', () => {
  const { alerts, show, activity } = setup((type) => type !== 'action' && type !== 'done')
  const send = (state: string, kind?: string) => alerts.terminal('pc1', 'linux', 'project',
    { termId: 'pty', agent: { kind: 'claude' }, status: { state, kind } })
  for (const kind of ['auth', 'permission', 'other']) send('blocked', kind)
  expect(activity()?.pending).toBe(1)
  send('blocked', 'question')
  send('working')
  send('done')
  send('error')
  expect(show().map((change) => change.params.category)).toEqual(['question', 'failed'])
  expect(activity()?.pending).toBe(0)
})

it('静音非阻塞提问后，轮次结束不覆盖待答状态，也不通过完成通知重复打扰', () => {
  const { alerts, emit, show, activity } = setup((type) => type !== 'question')
  emit({ method: 'item/completed', params: { threadId: 'chat', item: {
    id: 'item', type: 'agentMessage', questions: [{ title: 'private' }],
  } } })
  emit(turn('completed'), 11)
  expect(show()).toHaveLength(0)
  expect(activity()?.pending).toBe(1)
  alerts.attention('pc1', 'linux', [])
  expect(activity()?.pending).toBe(0)
})

it.each(['completed', 'failed'])('另一端已读时撤下 %s 对话通知，保留后续的新审批和其他电脑的提醒', (status) => {
  const { alerts, emit, cancel } = setup()
  emit(turn(status))
  emit(turn(status), 10, 'pc2')
  alerts.resultRead(address)
  expect(cancel()).toEqual([{ method: 'notifications.cancel', params: { address } }])
  emit(request, 11)
  alerts.resultRead(address)
  expect(cancel()).toHaveLength(1)
  alerts.resultRead({ ...address, desktopId: 'pc2' })
  expect(cancel()).toHaveLength(2)
})
