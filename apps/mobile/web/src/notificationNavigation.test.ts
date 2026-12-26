// @vitest-environment jsdom
import { applyServerRequest, emptyState, type AlertTap, type ServerRequest } from '@qn/codex-client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getGateway, setGateway } from './client'
import { useMobilePreferences } from './mobilePreferences'
import { startNotificationNavigation } from './notificationNavigation'
import { mobileAlerts, useApp, watchVisibleTerminal, type AgentSession } from './store'
import { useTerminalLaunch } from './terminalLaunch'
import { useToasts } from './toast'
import { MobileCodexTransport } from './transport'

const address = { desktopId: 'pc2', targetId: 'ssh', agent: 'codex' as const, threadId: 'conversation' }
const connections = ['pc1', 'pc2'].map((id) => ({ id, name: id, host: id, port: 38500, fp: id, desktopName: id, createdAt: 1 }))
const initial = useApp.getState()
const initialPrefs = useMobilePreferences.getState()
const taps: AlertTap[] = []
const calls: { method: string; params: Record<string, unknown> }[] = []
const openThread = vi.fn(async () => {
  useApp.setState({ page: 'chat', selectedThreadId: address.threadId, selectedAgent: address.agent, selectedTargetId: address.targetId })
  return true
})
const activate = vi.fn(async (id: string) => { useApp.setState({ activeId: id, eventsConnected: false }) })
let dispose: (() => void) | undefined
const wake = () => window.dispatchEvent(new Event('qn-resume'))
const shown = () => calls.findLast(({ method }) => method === 'notifications.show')?.params
const notifications = { instance: 'instance', through: 8, requests: [8], running: ['conversation'], completed: [] }
const approval = { id: 42, method: 'item/commandExecution/requestApproval', params: { threadId: address.threadId, command: 'private' } }
const respondApproval = vi.fn(async () => true)

beforeEach(() => {
  vi.stubGlobal('QnNative', {
    notificationVersion: () => 2,
    request(json: string) {
      const { id, method, params } = JSON.parse(json)
      calls.push({ method, params })
      const result = method === 'notifications.pending' ? taps.shift() ?? null : true
      queueMicrotask(() => window.__qnNativeCallback?.(JSON.stringify({ id, ok: true, result })))
      return '{"queued":true}'
    },
  })
  useMobilePreferences.setState({ chatNotifications: true })
  setGateway(null)
  vi.spyOn(getGateway(), 'rpc').mockImplementation(async (_conn, method, raw) => {
    if (method === 'projects.list') return [{ id: 'project', name: 'private', targetId: 'ssh', path: '/private' }]
    if (method === 'mobile.term.list') return { terminals: [{ alive: true, termId: 'pty', agent: { kind: 'claude', sessionId: 'session' } }] }
    if ((raw as { method?: string }).method === 'thread.attention.list') {
      return { threads: [{ threadId: address.threadId, agent: address.agent, approvals: 1, questions: 0 }] }
    }
    return { guardedNotifications: true, notifications }
  })
  useApp.setState({
    page: 'workspace', foregroundSince: 0, booting: false, connections, eventsConnected: true, activeId: 'pc2',
    targetStates: { ssh: { id: 'ssh', state: 'ready' } }, activate, loadAgentSettings: async () => {}, openThread, respondApproval,
    agentSettings: { defaultAgent: 'codex', agents: {}, agentTerminals: true, terminalEnabled: true },
    sessions: { 'codex:ssh': {
      opened: true, transport: new MobileCodexTransport('ssh', async () => ({})), loadedThreads: new Set([address.threadId]), queueHistoryPending: new Set(),
      state: applyServerRequest(emptyState(), approval as ServerRequest),
    } as AgentSession },
  })
})

afterEach(() => {
  dispose?.()
  mobileAlerts.reset()
  useApp.setState(initial, true)
  useMobilePreferences.setState(initialPrefs, true)
  useTerminalLaunch.setState({ request: null, background: [] })
  calls.length = taps.length = 0
  setGateway(null)
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it('冷启动和锁屏后先恢复目标电脑，事件流就绪后才打开，不补交原审批', async () => {
  useApp.setState({ booting: true, foregroundSince: null, activeId: 'pc1' })
  taps.push({ address, revision: 'cold', operation: 'accept' })
  dispose = startNotificationNavigation()
  useApp.setState({ booting: false })
  await Promise.resolve()
  expect(activate).not.toHaveBeenCalled()
  useApp.setState({ foregroundSince: Date.now() })
  await vi.waitFor(() => expect(activate).toHaveBeenCalledWith('pc2', 'workspace', { restore: false }))
  expect(openThread).not.toHaveBeenCalled()
  useApp.setState({ eventsConnected: true })
  await vi.waitFor(() => expect(openThread).toHaveBeenCalledWith(address.threadId, 'codex', undefined, { targetId: 'ssh' }))
  expect(respondApproval).not.toHaveBeenCalled()
  expect(calls.some((call) => call.method === 'notifications.cancel')).toBe(true)
})

it('同一按钮重复点按只提交一次，且传入目标进程和原始请求序号', async () => {
  dispose = startNotificationNavigation()
  useApp.getState().handleGatewayEvent({ name: 'codex.recv', payload: { targetId: 'ssh', seq: 8, agent: 'codex', msg: approval } })
  const revision = shown()!.revision as string
  expect(JSON.stringify(shown())).not.toContain('private')
  await vi.waitFor(() => expect(calls.some((call) => call.method === 'notifications.pending')).toBe(true))
  taps.push({ address, operation: 'accept', revision }, { address, operation: 'decline', revision })
  await new Promise((resolve) => setTimeout(resolve, 0))
  wake()
  await vi.waitFor(() => expect(openThread).toHaveBeenCalledTimes(2))
  expect(respondApproval).toHaveBeenCalledExactlyOnceWith(42, 'accept', { instance: 'instance', seq: 8, raw: JSON.stringify(approval) })
})

it('终端通知直达旧 PTY，不启动新会话，不把回复写进终端', async () => {
  taps.push({ address: { ...address, agent: 'claude', threadId: 'session', termId: 'pty', projectId: 'project' }, revision: '', operation: 'open' })
  dispose = startNotificationNavigation()
  await vi.waitFor(() => expect(useTerminalLaunch.getState().request).toMatchObject({ desktopId: 'pc2', focus: 'pty' }))
  expect(openThread).not.toHaveBeenCalled()
})

it('对话已删除，回到工作台并说明', async () => {
  openThread.mockImplementationOnce(async () => {
    useApp.setState({ missingThread: { ...address, title: null } })
    return false
  })
  taps.push({ address, revision: '', operation: 'open' })
  dispose = startNotificationNavigation()
  await vi.waitFor(() => expect(useToasts.getState().items.some((item) => item.message === '通知对应的对话已不可用')).toBe(true))
  expect(useApp.getState().page).toBe('workspace')
  expect(useApp.getState().missingThread).toBeNull()
})

it('完成后从通知回复沿用发送队列，不清空当前草稿或夹带注释', async () => {
  const send = vi.fn(async () => true)
  const existing = useApp.getState().sessions['codex:ssh']!
  useApp.setState({ draftText: '草稿', send, sessions: { 'codex:ssh': {
    ...existing, state: { threads: { conversation: { id: 'conversation', items: [], status: 'idle', activeTurnId: null, pendingApprovals: [] } } },
  } } })
  vi.mocked(getGateway().rpc).mockImplementation(async (_conn, _method, raw) =>
    (raw as { method?: string }).method === 'thread.attention.list' ? { threads: [] }
      : { guardedNotifications: true, notifications: { ...notifications, requests: [], running: [], completed: [8] } })
  mobileAlerts.agentEvent('pc2', { targetId: 'ssh', seq: 8, msg: {
    method: 'turn/completed', params: { threadId: address.threadId, turn: { id: 'turn', status: 'completed' } },
  } })
  taps.push({ address, operation: 'reply', revision: shown()!.revision as string, text: '继续' })
  dispose = startNotificationNavigation()
  await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith('继续', [], false, 'queue', { keepDraft: true }))
  expect(useApp.getState().draftText).toBe('草稿')
})

it.each([2, 3])('静音时撤下对应的通知，旧版按地址撤下（原生桥 v%s）', (version) => {
  window.QnNative!.notificationVersion = () => version
  dispose = startNotificationNavigation()
  mobileAlerts.agentEvent('pc2', { targetId: 'ssh', seq: 8, msg: { ...approval, id: version + 100 } })
  const revision = shown()!.revision as string
  useMobilePreferences.setState({ mutedNotifications: ['action'] })
  expect(calls.filter(({ method }) => method === 'notifications.cancel')).toEqual([
    { method: 'notifications.cancel', params: version === 3 ? { category: 'action' } : { address } },
  ])
  expect(mobileAlerts.take({ address, revision, operation: 'accept' })).toBeUndefined()
  mobileAlerts.agentEvent('pc2', { targetId: 'ssh', seq: 9, msg: { ...approval, id: 43 } })
  expect(calls.filter(({ method }) => method === 'notifications.show')).toHaveLength(1)
})

it('正在查看的终端不弹通知，其他终端和切到后台后的新状态仍提醒', () => {
  const leave = watchVisibleTerminal({ desktopId: 'pc2', targetId: 'ssh', projectId: 'project', termId: 'a' })
  const notify = (termId: string, kind: string) => mobileAlerts.terminal('pc2', 'ssh', 'project',
    { termId, status: { state: 'blocked', kind }, agent: { kind: 'claude' } })
  try {
    notify('a', 'question')
    expect(shown()).toBeUndefined()
    notify('b', 'permission')
    expect(shown()?.address).toMatchObject({ termId: 'b' })
    useApp.setState({ foregroundSince: null })
    notify('a', 'auth')
    expect(shown()?.address).toMatchObject({ termId: 'a' })
  } finally {
    leave()
  }
})
