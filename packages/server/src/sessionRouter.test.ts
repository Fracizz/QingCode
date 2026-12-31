import { expect, it, vi } from 'vitest'
import type { AgentKind } from '@qn/protocol'
import { JsonRpcAgentHost, type AgentHostHub } from './agentHost'
import { ReplayBuffer } from './replayBuffer'
import { SessionRouter } from './sessionRouter'

type Message = Record<string, unknown>
class Provider extends JsonRpcAgentHost {
  sent: Message[] = []
  stopped = false
  fail = false
  sleeping = false
  get hasScheduledWork() { return this.sleeping }
  protected async openAgent() {
    if (this.fail) throw new Error('provider failed')
    return {}
  }
  protected agentStatus() { return { running: !this.stopped } }
  protected sendToAgent(msg: Message) { this.sent.push(msg) }
  protected detachAgent() {}
  protected closeAgent() { this.stopped = true }
  receive(msg: Message) { this.emit(msg) }
  exit() { this.emitExit({ code: 1, signal: null }) }
}

function fixture(agent: AgentKind) {
  const send = vi.fn()
  const events = vi.fn()
  const interrupted = vi.fn()
  const hub = { send, broadcastRecv: events, broadcastEvt: vi.fn(), log: vi.fn(), replay: new ReplayBuffer() }
  const create = (h: AgentHostHub) => new Provider(h, agent, agent)
  const router = new SessionRouter(agent, hub, create, interrupted)
  const old = router.primary as Provider
  return { router, old, create, events, send, interrupted }
}

const start = { id: 4, method: 'turn/start', params: { threadId: 'a', clientUserMessageId: 'aaaaaaaa-bbbb-cccc-dddd-111111111111' } }
const running = { method: 'turn/started', params: { threadId: 'a', turn: { id: 't' } } }
const done = { method: 'turn/completed', params: { threadId: 'a', turn: { id: 't' } } }

it.each(['codex', 'claude', 'pi'] as const)('keeps %s ownership, replay and submission ids through drain', async agent => {
  const { router, old, create, send } = fixture(agent)
  await router.open()
  router.handleClientMessage(1, start)
  old.receive({ id: old.sent[0]!.id, result: {} })
  old.receive(running)
  expect(await router.stage(create)).toBe(true)
  const current = router.primary as Provider
  router.drain()
  expect(old.stopped).toBe(false)
  router.handleClientMessage(2, { method: 'turn/interrupt', id: 9, params: { threadId: 'a' } })
  expect(old.sent[1]?.method).toBe('turn/interrupt')
  old.receive({ id: old.sent[1]!.id, result: {} })
  router.handleClientMessage(1, { id: 10, method: 'thread/start' })
  expect(current.sent[0]?.method).toBe('thread/start')
  current.receive({ id: current.sent[0]!.id, result: { thread: { id: 'b' } } })
  current.receive({ ...running, params: { ...running.params, threadId: 'b' } })
  old.receive(done)
  expect(router.notificationSnapshot().running).toEqual(['b'])
  expect(router.replayPage({ sinceSeq: 0 }).events.map(e => e.seq)).toEqual([1, 2, 3])
  old.sleeping = true
  router.drain()
  expect(old.stopped).toBe(false)
  old.sleeping = false
  router.drain()
  expect(old.stopped).toBe(true)
  router.handleClientMessage(2, start)
  expect(current.sent[1]?.method).toBe('thread/resume')
  current.receive({ id: current.sent[1]!.id, result: { thread: { id: 'a' } } })
  expect(send).toHaveBeenLastCalledWith(2, expect.objectContaining({
    msg: expect.objectContaining({ id: 4, error: expect.objectContaining({ data: { code: 'delivery_unconfirmed' } }) }),
  }))
  expect(current.sent).toHaveLength(2)
  router.handleClientMessage(2, { ...start, params: { threadId: 'a' } })
  expect(current.sent[2]?.method).toBe('turn/start')
  router.shutdown()
})

it('keeps the incumbent on a failed open and isolates a sibling crash', async () => {
  const { router, old, create, interrupted } = fixture('codex')
  await router.open()
  old.receive(running)
  await expect(router.stage(hub => Object.assign(create(hub), { fail: true }))).rejects.toThrow('provider failed')
  expect(router.primary).toBe(old)
  expect(router.activeTurns).toBe(1)
  expect(await router.stage(create)).toBe(true)
  const current = router.primary as Provider
  current.receive({ ...running, params: { ...running.params, threadId: 'b' } })
  old.exit()
  expect(interrupted).toHaveBeenCalledWith(new Set(['a']))
  expect(router.activeTurns).toBe(1)
  router.shutdown()
})

it('serializes a send with release and refuses to send when resume fails', async () => {
  const { router, old, create, send } = fixture('claude')
  await router.open()
  old.receive(running)
  old.receive(done)
  old.sleeping = true
  const release = vi.fn(async (id: string) => id === 'a')
  Object.assign(old, { releaseThread: release })
  await router.stage(create)
  router.drain()
  router.handleClientMessage(1, start)
  const current = router.primary as Provider
  await vi.waitFor(() => expect(current.sent[0]?.method).toBe('thread/resume'))
  const error = { code: -32000, message: 'resume failed' }
  current.receive({ id: current.sent[0]!.id, error })
  expect(current.sent).toHaveLength(1)
  expect(send).toHaveBeenLastCalledWith(1, { t: 'codex.recv', seq: null, msg: { id: 4, error } })
  router.shutdown()
})

it('waits for a concurrent initial open before starting the candidate', async () => {
  const { router, create, old } = fixture('codex')
  const opening = router.open()
  const staged = router.stage(create)
  await opening
  expect(await staged).toBe(true)
  expect(router.primary).not.toBe(old)
  router.shutdown()
})
