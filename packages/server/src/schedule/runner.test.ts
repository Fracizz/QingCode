import { realpathSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SCHEDULE_WARMUP_PROMPT, type AgentKind } from '@qn/protocol'
import type { AgentHost } from '../agentHost'
import type { ClaudeWarmup, ClaudeWarmupRun } from './claudeWarmup'
import { ScheduleRunner, warmupWindows, type ScheduledExecution } from './runner'

const agents = ['codex', 'claude', 'pi'] as const
const project = realpathSync.native(process.cwd())

function setup(agent: AgentKind, sandbox = 'readOnly', existing = { cwd: project, status: 'idle' }) {
  const threadId = 'scheduled-thread'
  const turnId = 'scheduled-turn'
  const update = vi.fn(() => true)
  const open = vi.fn(async () => ({ initialize: null, lastSeq: 0 }))
  const send = vi.fn((_clientId: number, msg: { id: number; method: string; params: unknown }) => {
    if (msg.method === 'thread/start') {
      runner.receiveResponse(agent, { id: msg.id, result: {
        thread: { id: threadId }, sandbox: { type: sandbox }, approvalPolicy: 'on-request', approvalsReviewer: 'user',
      } })
    } else if (msg.method === 'thread/read' || msg.method === 'thread/resume') {
      runner.receiveResponse(agent, { id: msg.id, result: {
        thread: { id: threadId, cwd: existing.cwd, ephemeral: false, status: { type: existing.status } },
      } })
    } else if (msg.method === 'turn/start') {
      runner.receive(agent, { method: 'turn/started', params: { threadId, turn: { id: turnId } } })
      runner.receiveResponse(agent, { id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    } else if (msg.method === 'turn/interrupt') {
      runner.receive(agent, { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } })
    } else if (msg.method === 'account/rateLimits/read' || msg.method === 'qingcode/claude/quota/read') {
      runner.receiveResponse(agent, { id: msg.id, result: { rateLimits: {
        primary: { usedPercent: 3, resetsAt: 1_800_018_000, windowDurationMins: 300 },
        secondary: { usedPercent: 41, resetsAt: 1_800_500_000, windowDurationMins: 10_080 },
      } } })
    }
  })
  const host = { open, handleClientMessage: send, detach: vi.fn() } as unknown as AgentHost
  const runner = new ScheduleRunner({ codex: host, claude: host, pi: host })
  return {
    runner, update, open, send, threadId, turnId, host,
    start: (continueThreadId?: string, patch?: Partial<ScheduledExecution>) => runner.start({
      taskId: 'task', agent, cwd: continueThreadId ? project : '/project', continueThreadId, prompt: 'Hello',
      runtime: {}, update, ...patch,
    }),
  }
}

async function startWithPendingTurn(agent: AgentKind, elapsed: number) {
  vi.useFakeTimers()
  const context = setup(agent)
  const { start, send, threadId } = context
  const respond = send.getMockImplementation()!
  send.mockImplementation((client, msg) => {
    if (msg.method !== 'turn/start') respond(client, msg)
  })
  start(threadId)
  await vi.advanceTimersByTimeAsync(elapsed)
  const request = send.mock.lastCall![1]
  expect(request.method).toBe('turn/start')
  return { ...context, request }
}

afterEach(() => vi.useRealTimers())

describe('定时会话执行器', () => {
  it('isolates a scheduled turn from a different provider exiting during upgrade', async () => {
    const { runner, start, send, threadId } = setup('codex')
    start()
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    runner.exited('codex', new Set(['other']))
    expect(runner.busy).toBe(true)
    runner.exited('codex', new Set([threadId]))
    expect(runner.busy).toBe(false)
  })

  it.each(agents)('用 %s 的原生权限启动独立会话，并关联准确的轮次', async (agent) => {
    const { runner, update, start, open, send, threadId, turnId } = setup(agent)
    start()
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    expect(open).toHaveBeenCalledWith({ requireSameConfiguration: true })
    expect(send.mock.calls[0]?.[1]).toMatchObject({ method: 'thread/start', params: { cwd: '/project', ephemeral: false } })
    const params = send.mock.calls[1]?.[1].params
    expect(params).toMatchObject({ threadId, input: [{ type: 'text', text: 'Hello' }] })
    if (agent === 'codex') expect(params).toMatchObject({
      sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalsReviewer: 'user', approvalPolicy: 'on-request',
    })
    if (agent === 'claude') expect(params).toMatchObject({ claudePermissionMode: 'plan' })
    if (agent === 'pi') expect(params).toEqual({ threadId, input: [{ type: 'text', text: 'Hello', text_elements: [] }] })

    runner.receive(agent, { method: 'turn/completed', params: { threadId, turn: { id: 'unrelated', status: 'completed' } } })
    expect(runner.busy).toBe(true)
    runner.receive(agent, { id: 'approval', method: 'item/tool/requestUserInput', params: { threadId, turnId } })
    expect(update).toHaveBeenLastCalledWith({ status: 'waiting', threadId })
    expect(send).toHaveBeenCalledTimes(2)
    runner.receive(agent, { method: 'serverRequest/resolved', params: { requestId: 'approval' } })
    expect(update).toHaveBeenLastCalledWith({ status: 'running', threadId })
    runner.receive(agent, { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'succeeded', threadId }), undefined)
    expect(runner.busy).toBe(false)
  })

  it('Codex 未确认只读权限时不发提示词', async () => {
    const { update, send, start } = setup('codex', 'workspaceWrite')
    start()
    await vi.waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed', reason: 'permissionsUnavailable',
    }), undefined))
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each(agents)('把 %s 的已选任务技能和正文一起发送', async (agent) => {
    const { runner, send, threadId, turnId, update } = setup(agent)
    const skill = { name: agent === 'pi' ? 'skill:review' : 'review', path: '/skills/review/SKILL.md' }
    const prompt = `/${skill.name} 检查进展 $UNKNOWN /tmp/status`
    runner.start({ taskId: 'task', agent, cwd: project, prompt, skills: [skill], runtime: {}, update })
    await vi.waitFor(() => expect(send.mock.calls.at(-1)?.[1]).toMatchObject({
      method: 'turn/start', params: { input: [
        { type: 'skill', ...skill },
        { type: 'text', text: agent === 'codex' ? `/${skill.name} 检查进展 $UNKNOWN /tmp/status` : '检查进展 $UNKNOWN /tmp/status' },
      ] },
    }))
    runner.receive(agent, { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
  })

  it.each(agents)('继续 %s 对话时把提示词发到原 ID，并按实际轮次更新历史', async (agent) => {
    const { runner, send, start, threadId, turnId, update } = setup(agent)
    start(threadId)
    expect(runner.blocksClientRequest(agent, { method: 'turn/start', params: { threadId } })).toBe(true)
    expect(runner.blocksClientRequest(agent, { method: 'thread/read', params: { threadId } })).toBe(false)
    await vi.waitFor(() => expect(send.mock.calls.at(-1)?.[1].method).toBe('turn/start'))
    const expectedMethods = agent === 'codex' ? ['thread/read', 'thread/resume', 'turn/start'] : ['thread/read', 'turn/start']
    expect(send.mock.calls.map(([, msg]) => msg.method)).toEqual(expectedMethods)
    expect(send.mock.calls.at(-1)?.[1].params).toMatchObject({ threadId, qingcodeScheduledContinuation: true })
    runner.receive(agent, { method: 'turn/completed', params: { threadId, turn: { id: 'other', status: 'completed' } } })
    expect(runner.busy).toBe(true)
    runner.receive(agent, { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'succeeded', threadId }), undefined)
  })

  it.each([
    { cwd: project, status: 'active', reason: 'threadBusy', outcome: 'skipped' },
    { cwd: path.dirname(project), status: 'idle', reason: 'threadUnavailable', outcome: 'failed' },
  ])('已有对话 $reason 时只读取元数据', async ({ cwd, status, reason, outcome }) => {
    const { start, threadId, update, send } = setup('codex', 'readOnly', { cwd, status })
    start(threadId)
    await vi.waitFor(() => expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: outcome, reason }), undefined))
    expect(send.mock.calls.map(([, msg]) => msg.method)).toEqual(['thread/read'])
  })

  it('保留 Claude 拒绝时给出的限额重置时间并中断轮次', async () => {
    const { runner, send, update, start, threadId } = setup('claude')
    start()
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    const reset = Math.floor(Date.now() / 1000) + 600
    runner.receive('claude', { method: 'account/rateLimits/updated', params: {
      rateLimits: { rateLimitReachedType: 'rate_limit_reached', rejectionResetsAt: reset },
    } })
    expect(send.mock.calls.at(-1)?.[1]).toMatchObject({ method: 'turn/interrupt' })
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'rateLimited', threadId }), reset * 1000)
  })

  it.each(agents)('续用 %s 会话时，启动超时后仍按迟到的回执中断本轮并释放调度器', async (agent) => {
    const { runner, send, update, threadId, turnId, request } = await startWithPendingTurn(agent, 61_000)
    runner.receive(agent, { method: 'turn/started', params: { threadId, turn: { id: 'other' } } })
    expect(send.mock.lastCall![1]).toBe(request)
    runner.receiveResponse(agent, { id: request.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    await vi.advanceTimersByTimeAsync(0)
    expect(send.mock.lastCall![1]).toMatchObject({ method: 'turn/interrupt', params: { threadId, turnId } })
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'interrupted', reason: 'timeout' }), undefined)
    expect(runner.busy).toBe(false)
  })

  it('先收到完成事件，再收到超时的启动回执时，不重复中断或改写运行记录', async () => {
    const { runner, send, update, threadId, turnId, request } = await startWithPendingTurn('pi', 76_000)
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'interrupted', reason: 'timeout' }), undefined)
    update.mockClear()
    runner.receive('pi', { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    runner.receiveResponse('pi', { id: request.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(runner.busy).toBe(false)
    expect(send.mock.lastCall![1].method).toBe('turn/start')
    expect(update).not.toHaveBeenCalled()
  })

  it('打开 Agent 超时会释放目标，迟到的打开结果不能继续启动会话', async () => {
    vi.useFakeTimers()
    const { runner, start, open, send, update } = setup('codex')
    let opened!: () => void
    open.mockImplementationOnce(() => new Promise((resolve) => {
      opened = () => resolve({ initialize: null, lastSeq: 0 })
    }))
    start()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(runner.busy).toBe(false)
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed', reason: 'timeout' }), undefined)
    opened()
    await vi.advanceTimersByTimeAsync(0)
    expect(send).not.toHaveBeenCalled()
  })

  it('回执一直缺失时，等 Agent 确认没有待启动和进行中轮次再释放目标', async () => {
    const { runner, host, update } = await startWithPendingTurn('pi', 61_000)
    Object.assign(host, { activeTurns: 0, hasPendingTurns: true })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(runner.busy).toBe(true)
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'interrupted', reason: 'timeout' }), undefined)
    update.mockClear()
    Object.assign(host, { activeTurns: 1, hasPendingTurns: false })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(runner.busy).toBe(true)
    Object.assign(host, { activeTurns: 0 })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(runner.busy).toBe(false)
    expect(update).not.toHaveBeenCalled()
  })

  it.each(['codex', 'claude'] as const)('%s 预热用临时对话发最小提示词，并记录读到的窗口', async (agent) => {
    const { runner, update, send, start, threadId, turnId } = setup(agent)
    start(undefined, { kind: 'warmup', prompt: SCHEDULE_WARMUP_PROMPT })
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    expect(send.mock.calls[0]?.[1]).toMatchObject({ method: 'thread/start', params: { ephemeral: true } })
    expect(send.mock.calls[1]?.[1].params).toMatchObject({ input: [{ type: 'text', text: SCHEDULE_WARMUP_PROMPT }] })

    runner.receive(agent, { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    await vi.waitFor(() => expect(update).toHaveBeenCalled())
    // 轮次已经启动窗口，收尾时补读一次额度写进运行记录。
    expect(send.mock.calls[2]?.[1].method).toBe(agent === 'claude' ? 'qingcode/claude/quota/read' : 'account/rateLimits/read')
    expect(update).toHaveBeenLastCalledWith({
      status: 'succeeded', threadId, reason: undefined, kind: 'warmup',
      warmup: {
        primary: { usedPercent: 3, resetsAt: 1_800_018_000, windowDurationMins: 300 },
        secondary: { usedPercent: 41, resetsAt: 1_800_500_000, windowDurationMins: 10_080 },
      },
    }, undefined)
  })

  it('Claude 预热走终端执行，不打开对话通道，也不受对话通道事件影响', async () => {
    const { host, update, open, send } = setup('claude')
    const warmup = { primary: { usedPercent: 2, resetsAt: 1_800_018_000, windowDurationMins: 300 }, secondary: null }
    let settle!: (run: ClaudeWarmupRun) => void
    const run = vi.fn<ClaudeWarmup>(() => new Promise((resolve) => { settle = resolve }))
    const ended = vi.fn()
    const runner = new ScheduleRunner({ codex: host, claude: host, pi: host }, ended, run)
    const start = () => runner.start({
      taskId: 'task', agent: 'claude', kind: 'warmup', cwd: project, prompt: SCHEDULE_WARMUP_PROMPT,
      runtime: { claudeConfigDir: project }, update,
    })
    start()
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ prompt: SCHEDULE_WARMUP_PROMPT, runtime: { claudeConfigDir: project } }))
    expect(runner.blocksUpgrade).toBe(true)
    expect(runner.matchesOpen('claude', {})).toBe(true)
    runner.exited('claude')
    runner.receive('claude', { method: 'account/rateLimits/updated', params: { rateLimits: { rateLimitReachedType: 'x' } } })
    expect(runner.busy).toBe(true)
    settle({ status: 'succeeded', warmup })
    await vi.waitFor(() => expect(runner.busy).toBe(false))
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'succeeded', kind: 'warmup', warmup }), undefined)
    expect(ended).toHaveBeenCalledTimes(1)

    // 停止任务时关闭 CLI，之后的结果不再改写记录。
    start()
    update.mockClear()
    runner.stop()
    expect(run.mock.lastCall![0].signal.aborted).toBe(true)
    settle({ status: 'failed', reason: 'agentExited' })
    await Promise.resolve()
    expect(update).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ status: 'interrupted' }), undefined)
    expect(open).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('预热已经收到额度推送时不再补读', async () => {
    const { runner, update, send, start, threadId, turnId } = setup('codex')
    start(undefined, { kind: 'warmup', prompt: SCHEDULE_WARMUP_PROMPT })
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    runner.receive('codex', { method: 'account/rateLimits/updated', params: { rateLimits: {
      primary: { usedPercent: 1, resetsAt: 1_800_000_000, windowDurationMins: 300 },
    } } })
    runner.receive('codex', { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    await vi.waitFor(() => expect(update).toHaveBeenCalled())
    expect(send).toHaveBeenCalledTimes(2)
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'succeeded', kind: 'warmup',
      warmup: { primary: { usedPercent: 1, resetsAt: 1_800_000_000, windowDurationMins: 300 }, secondary: null },
    }), undefined)
  })

  it('额度耗尽时只按限额收尾，不使用重置卡', async () => {
    const { runner, update, send, start, threadId } = setup('codex')
    const resetsAt = Math.floor(Date.now() / 1000) + 3600
    start()
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    runner.receive('codex', { method: 'account/rateLimits/updated', params: { rateLimits: {
      rateLimitReachedType: 'rate_limit_reached',
      primary: { usedPercent: 100, resetsAt, windowDurationMins: 300 },
    } } })
    expect(update).toHaveBeenLastCalledWith({ status: 'rateLimited', threadId, reason: undefined }, resetsAt * 1000)
    expect(send.mock.calls.map(([, msg]) => msg.method)).not.toContain('account/rateLimitResetCredit/consume')
  })

  it('额度窗口解析兼容读取响应与推送快照', () => {
    expect(warmupWindows({ rateLimitsByLimitId: { codex: { primary: { usedPercent: 5 } } } }))
      .toEqual({ primary: { usedPercent: 5, resetsAt: null, windowDurationMins: null }, secondary: null })
    expect(warmupWindows({ secondary: { usedPercent: 10, resetsAt: 1, windowDurationMins: 10_080 } }))
      .toEqual({ primary: null, secondary: { usedPercent: 10, resetsAt: 1, windowDurationMins: 10_080 } })
    expect(warmupWindows({ rateLimits: { primary: { resetsAt: 1 }, secondary: null } })).toBeUndefined()
    expect(warmupWindows(null)).toBeUndefined()
  })

  it('超时后只发送一次对本轮的中断', async () => {
    vi.useFakeTimers()
    const { start, send, update, threadId, turnId } = setup('pi')
    start()
    await vi.advanceTimersByTimeAsync(3600_000)
    expect(send.mock.calls[2]?.[1]).toMatchObject({ method: 'turn/interrupt', params: { threadId, turnId } })
    expect(send).toHaveBeenCalledTimes(3)
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'interrupted', reason: 'timeout' }), undefined)
  })
})
