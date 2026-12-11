import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { type AgentKind, type DelegationRunParams } from '@qn/protocol'
import type { AgentHost } from '../agentHost'
import { isScheduleClient, ScheduleRunner } from '../schedule/runner'
import { DelegationRunner, isDelegationClient } from './runner'

type Rpc = { id: number; method: string; params: Record<string, unknown> }
const dirs: string[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'qn-delegation-'))
  dirs.push(dir)
  const update = vi.fn()
  const scheduled = vi.fn(() => true)
  let nextTurn = 0
  let earlyApproval = false
  let manualBusy = false
  const createHost = (agent: AgentKind) => ({
    open: vi.fn(async () => ({ initialize: null, lastSeq: 0 })),
    detach: vi.fn(),
    handleClientMessage: vi.fn((client: number, msg: Rpc) => {
      const reply = (result: unknown) => {
        if (isScheduleClient(client)) schedule.receiveResponse(agent, { id: msg.id, result })
        else if (isDelegationClient(client)) runner.receiveResponse(client, agent, { id: msg.id, result })
      }
      if (msg.method === 'thread/start') {
        reply({
          thread: { id: 'thread' + client }, sandbox: { type: 'readOnly' },
          approvalPolicy: 'on-request', approvalsReviewer: 'user',
        })
      } else if (msg.method === 'thread/read' || msg.method === 'thread/resume') {
        reply({ thread: { id: msg.params.threadId, cwd: dir, status: { type: manualBusy ? 'active' : 'idle' } } })
      } else if (msg.method === 'turn/start') {
        const turnId = 'turn' + ++nextTurn
        if (earlyApproval && isDelegationClient(client)) {
          emit(agent, 'item/tool/requestUserInput', { turnId, threadId: msg.params.threadId }, 'approval')
        }
        reply({ turn: { id: turnId, status: 'inProgress' } })
      } else if (msg.method === 'turn/interrupt') {
        reply({})
        emit(agent, 'turn/completed', { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: 'interrupted' } })
      } else {
        reply({})
      }
    }),
  })
  const fake = { codex: createHost('codex'), claude: createHost('claude'), pi: createHost('pi') }
  const hosts = fake as unknown as Record<AgentKind, AgentHost>
  const emit = (agent: AgentKind, method: string, params: Record<string, unknown>, id?: string) => {
    const msg = { method, params, ...(id ? { id } : {}) }
    schedule.receive(agent, msg)
    runner.receive(agent, msg)
  }
  const schedule = new ScheduleRunner(hosts)
  const warn = vi.fn()
  const runner = new DelegationRunner(dir, hosts, update, warn)
  const launch = (id: string, extra: Partial<DelegationRunParams> = {}) =>
    runner.run({ id, agent: 'codex', cwd: dir, prompt: '请'.repeat(45) + '\n下一行', runtime: {}, ...extra })
  return {
    dir, fake, hosts, emit, schedule, scheduled, runner, update, launch, warn,
    approval: () => { earlyApproval = true },
    manualBusy: () => { manualBusy = true },
  }
}

it.each(['codex', 'claude', 'pi'] as const)('创建 %s 持久会话，命名并保留最后一条消息', async (agent) => {
  const { runner, fake, launch, emit, warn } = setup()
  expect(await launch('task', { agent, model: 'model', effort: 'high' })).toMatchObject({ status: 'starting', turns: 0 })
  await vi.waitFor(() => expect(runner.read('task')).toMatchObject({ status: 'running', turns: 1 }))
  const threadId = runner.read('task').threadId
  const calls = fake[agent].handleClientMessage.mock.calls.map(([, msg]) => msg)
  expect(calls[0]).toMatchObject({ method: 'thread/start', params: { ephemeral: false } })
  expect(calls[1]).toMatchObject({ method: 'thread/name/set', params: { threadId, name: '派发：' + '请'.repeat(40) } })
  expect(calls[2]).toMatchObject({ method: 'turn/start', params: { threadId, model: 'model', effort: 'high' } })
  emit(agent, 'item/completed', { threadId, turnId: 'turn1', item: { type: 'agentMessage', text: '第一条' } })
  emit(agent, 'item/completed', { threadId, turnId: 'turn1', item: { type: 'agentMessage', text: '结'.repeat(8001) } })
  emit(agent, 'item/completed', { threadId, turnId: 'other', item: { type: 'agentMessage', text: '其他轮' } })
  emit(agent, 'turn/completed', { threadId, turn: { id: 'turn1', status: 'completed', items: [] } })
  expect(runner.list()).toMatchObject([{ threadId, status: 'completed', result: '结'.repeat(8000) }])
  expect(runner.busy).toBe(false)
  expect(warn).not.toHaveBeenCalled()
})

it('审批先于回执抵达，等待所有请求解决后恢复，随后可中断并追问', async () => {
  const { runner, fake, launch, emit, approval } = setup()
  approval()
  await launch('task')
  await vi.waitFor(() => expect(runner.read('task').status).toBe('waiting'))
  const threadId = runner.read('task').threadId
  emit('codex', 'item/tool/requestUserInput', { turnId: 'turn1', threadId }, 'question')
  emit('codex', 'serverRequest/resolved', { requestId: 'approval' })
  expect(runner.read('task').status).toBe('waiting')
  emit('codex', 'serverRequest/resolved', { requestId: 'question' })
  expect(runner.read('task').status).toBe('running')
  expect(fake.codex.handleClientMessage.mock.calls.map(([, msg]) => msg.method)).toEqual(['thread/start', 'thread/name/set', 'turn/start'])
  await expect(runner.send({ id: 'task', prompt: '再检查' })).rejects.toMatchObject({ code: 'busy' })
  expect(runner.stop('task').status).toBe('interrupted')
  expect(await runner.send({ id: 'task', prompt: '再检查' })).toMatchObject({ turns: 2, threadId, status: 'waiting' })
  runner.stop('task')
})

it('拒绝用户已经接管并正在运行的会话，保留原任务终态', async () => {
  const { runner, launch, manualBusy } = setup()
  await launch('task')
  await vi.waitFor(() => expect(runner.read('task').status).toBe('running'))
  runner.stop('task')
  manualBusy()
  await expect(runner.send({ id: 'task', prompt: '继续' })).rejects.toMatchObject({ code: 'busy' })
  expect(runner.read('task')).toMatchObject({ turns: 1, status: 'interrupted' })
})

it('最多四个派发，与定时任务同时工作，重启恢复未结束记录', async () => {
  const { runner, fake, dir, hosts, launch, schedule, scheduled, emit, warn, update } = setup()
  schedule.start({ agent: 'codex', cwd: dir, taskId: 'schedule', prompt: '定时任务', runtime: {}, update: scheduled })
  const tasks = ['one', 'two', 'three', 'four']
  await Promise.all(tasks.map((id) => launch(id)))
  await expect(launch('five')).rejects.toMatchObject({ code: 'busy' })
  await vi.waitFor(() => expect(runner.list().filter(({ status }) => status === 'running')).toHaveLength(4))
  expect(schedule.busy).toBe(true)
  const clients = fake.codex.handleClientMessage.mock.calls.filter(([, msg]) => msg.method === 'turn/start').map(([client]) => client)
  expect(new Set(clients).size).toBe(5)
  emit('codex', 'turn/completed', { threadId: 'thread-1', turn: { id: 'turn1', status: 'completed' } })
  expect(schedule.busy).toBe(false)
  expect(runner.list().every(({ status }) => status === 'running')).toBe(true)
  runner.shutdown()
  const restarted = new DelegationRunner(dir, hosts, update, warn)
  expect(restarted.list()).toHaveLength(4)
  expect(restarted.list().every(({ status, error }) => status === 'failed' && error === 'daemon_restart')).toBe(true)
})

it('单轮一小时超时后中断并记录原因', async () => {
  const { launch, runner } = setup()
  vi.useFakeTimers()
  await launch('task')
  await vi.waitFor(() => expect(runner.read('task').status).toBe('running'))
  await vi.advanceTimersByTimeAsync(60 * 60_000)
  expect(runner.read('task')).toMatchObject({ status: 'failed', error: 'timeout', turns: 1 })
})
