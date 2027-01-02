import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { withoutAgentToolGuide, type AgentKind } from '@qn/protocol'
import type { AgentHost } from '../agentHost'
import { CollaborationService } from './service'

type Request = { id: number; method: string; params: Record<string, unknown> }
let dir = ''
let cwd = ''
let service: CollaborationService
let sent: Request[] = []
let threads = 0
let working = true
const changed = vi.fn()

/** Stands in for the daemon: requests get a reply, events go to the runners first and then to the service. */
function event(agent: AgentKind, method: string, params: Record<string, unknown>, id?: number) {
  const msg = { method, params, ...(id === undefined ? {} : { id }) }
  for (const runner of service.runners) runner.receive(agent, msg)
  service.observe(agent, msg)
}
const host = (agent: AgentKind) => ({
  activeTurns: 0, hasPendingTurns: false, open: vi.fn(async () => ({ initialize: null, lastSeq: 0 })), detach: vi.fn(),
  handleClientMessage(clientId: number, msg: Request) {
    sent.push(msg)
    const reply = (result: unknown) => service.runnerFor(clientId)!.receiveResponse(agent, { id: msg.id, result })
    if (msg.method === 'thread/start') reply({
      thread: { id: `child-${++threads}` }, sandbox: { type: 'readOnly' }, approvalPolicy: 'on-request', approvalsReviewer: 'user',
    })
    if (msg.method === 'turn/start') reply({ turn: { id: `turn-${msg.params.threadId as string}`, status: 'inProgress' } })
    if (msg.method === 'turn/interrupt') finish(msg.params.threadId as string, 'interrupted', agent)
  },
}) as unknown as AgentHost
const finish = (threadId: string, status = 'completed', agent: AgentKind = 'codex') =>
  event(agent, 'turn/completed', { threadId, turn: { id: `turn-${threadId}`, status } })
const answer = (threadId: string, text: string) =>
  event('codex', 'item/completed', { threadId, item: { type: 'agentMessage', id: 'a', text } })

const create = () => new CollaborationService(dir, { codex: host('codex'), claude: host('claude'), pi: host('pi') },
  { changed, working: () => working, unavailable: () => undefined, workEnded: vi.fn(), warn: vi.fn() })
const enable = (threadId = 'parent') =>
  service.set('claude', { threadId, cwd, enabled: true, runtimes: { codex: {}, claude: {} } })
const turn = (text: string, threadId = 'parent') =>
  ({ id: 1, method: 'turn/start', params: { threadId, input: [{ type: 'text', text, text_elements: [] }] } })
const textOf = (msg: unknown) => (msg as ReturnType<typeof turn>).params.input[0]!.text
const grantOf = (threadId = 'parent') => /--grant (\S+)/.exec(textOf(service.withGuide('claude', turn('hi', threadId))))![1]!
const start = (grant: string, agent = 'codex') => service.start({ grant, agent, prompt: 'Review the diff\nin detail' })

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-collaboration-'))
  cwd = fs.realpathSync.native(dir)
  sent = []
  threads = 0
  working = true
  changed.mockClear()
  service = create()
})
afterEach(() => {
  service.stop()
  fs.rmSync(dir, { recursive: true, force: true })
})

it('tells only the chat that was allowed, and hides the note from the user', () => {
  expect(service.withGuide('claude', turn('hi'))).toEqual(turn('hi'))
  expect(enable()).toEqual({ enabled: true, children: [] })
  const message = textOf(service.withGuide('claude', turn('hi')))
  expect(message).toContain('--agent codex|claude')
  expect(withoutAgentToolGuide(message)).toBe('hi')
  expect(service.withGuide('claude', turn('/compact'))).toEqual(turn('/compact'))
  expect(service.withGuide('claude', turn('hi', 'other'))).toEqual(turn('hi', 'other'))
  expect(service.withGuide('codex', turn('hi'))).toEqual(turn('hi'))
})

it('starts a chat that asks for approval and returns its answer', async () => {
  enable()
  const grant = grantOf()
  const chat = await start(grant)
  expect(chat).toMatchObject({ status: 'running', threadId: 'child-1', title: 'Review the diff' })
  expect(sent[0]).toMatchObject({ method: 'thread/start', params: { cwd, sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user' } })
  expect(service.get('claude', 'parent').children).toHaveLength(1)
  expect(service.get('codex', 'child-1').parent).toEqual({ agent: 'claude', threadId: 'parent' })
  expect(JSON.stringify(service.get('claude', 'parent'))).not.toContain(grant)

  event('codex', 'item/commandExecution/requestApproval', { threadId: 'child-1', turnId: 'turn-child-1' }, 9)
  expect(await service.read({ grant, id: chat.id })).toMatchObject({ status: 'waiting' })
  event('codex', 'serverRequest/resolved', { threadId: 'child-1', requestId: 9 })
  const reading = service.read({ grant, id: chat.id, wait: 30 })
  answer('child-1', 'Looks good')
  finish('child-1')
  expect(await reading).toMatchObject({ status: 'completed', result: 'Looks good' })

  // The user continues the started chat by hand.
  event('codex', 'turn/started', { threadId: 'child-1', turn: { id: 'next' } })
  expect(await service.read({ grant, id: chat.id })).not.toHaveProperty('result')
  answer('child-1', 'Second answer')
  event('codex', 'turn/completed', { threadId: 'child-1', turn: { id: 'next', status: 'completed' } })
  expect(await service.read({ grant, id: chat.id })).toMatchObject({ status: 'completed', result: 'Second answer' })
})

it('runs Claude chats in the mode that asks for approval', async () => {
  enable()
  await start(grantOf(), 'claude')
  expect(sent[1]).toMatchObject({ method: 'turn/start', params: { claudePermissionMode: 'default' } })
})

it('rejects other chats, idle chats, unavailable agents and nesting', async () => {
  enable()
  const grant = grantOf()
  await expect(start('guess')).rejects.toMatchObject({ code: 'permission' })
  await expect(start(grant, 'pi')).rejects.toMatchObject({ code: 'params' })
  working = false
  await expect(start(grant)).rejects.toMatchObject({ code: 'conflict' })
  working = true
  const chat = await start(grant)
  expect(() => service.set('codex', { threadId: 'child-1', cwd, enabled: true, runtimes: { codex: {} } })).toThrow()
  enable('second')
  await expect(service.read({ grant: grantOf('second'), id: chat.id })).rejects.toMatchObject({ code: 'not_found' })
  expect(sent.filter(({ method }) => method === 'thread/start')).toHaveLength(1)
})

it('runs at most three chats, and stops them with the chat that started them', async () => {
  enable()
  const grant = grantOf()
  await Promise.all([start(grant), start(grant), start(grant)])
  await expect(start(grant)).rejects.toMatchObject({ code: 'conflict' })
  service.stopChildren('claude', 'parent')
  await vi.waitFor(() => expect(service.list({ grant }).chats.map(({ status }) => status)).toEqual(Array(3).fill('interrupted')))
  expect(await start(grant)).toMatchObject({ status: 'running' })
})

it.each([
  ['switched off', () => { service.set('claude', { threadId: 'parent', cwd, enabled: false }) }],
  ['archived', () => event('claude', 'thread/archived', { threadId: 'parent' })],
  ['in a project that lost trust', () => service.disableProject(cwd)],
])('ends access when the chat is %s', async (_name, end) => {
  enable()
  const grant = grantOf()
  await start(grant)
  end()
  await expect(start(grant)).rejects.toMatchObject({ code: 'permission' })
  expect(service.get('claude', 'parent')).toMatchObject({ enabled: false, children: [{ status: 'interrupted' }] })
  enable()
  expect(grantOf()).not.toBe(grant)
})

it('reports a usage limit without trying again', async () => {
  enable()
  const chat = await start(grantOf())
  event('codex', 'turn/completed', { threadId: 'child-1', turn: { id: 'turn-child-1', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } } })
  expect(await service.read({ grant: grantOf(), id: chat.id })).toMatchObject({ status: 'rateLimited' })
  expect(sent.filter(({ method }) => method === 'turn/start')).toHaveLength(1)
})

it('keeps permission and results across a restart, and marks unfinished chats as stopped', async () => {
  enable()
  const grant = grantOf()
  const [done, open] = [await start(grant), await start(grant)]
  answer('child-1', 'Done')
  finish('child-1')
  const saved = fs.readFileSync(path.join(dir, 'collaboration.json'), 'utf8')
  service.stop()
  fs.writeFileSync(path.join(dir, 'collaboration.json'), saved)
  service = create()
  expect(await service.read({ grant, id: done.id })).toMatchObject({ status: 'completed', result: 'Done' })
  expect(await service.read({ grant, id: open.id })).toMatchObject({ status: 'interrupted' })
})
