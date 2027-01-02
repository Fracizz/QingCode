import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { encodeFrame, MAX_FRAME_BYTES, PROMPT_SUGGESTION_METHOD, type ServerMessage } from '@qn/protocol'
import { describe, expect, it, vi } from 'vitest'
import { codexAccountIdentity, CodexHost, describeCodexExit } from './codexHost'
import { agentConfigEnv, parseAgentConfigDir } from './agentHost'
import { ProjectExtraDirs } from './projectDirs'

it('账号只比较可辨认的邮箱或认证类型，不因升降套餐和空值误报', () => {
  const identity = (email: unknown, planType: string) => codexAccountIdentity({ account: { type: 'chatgpt', email, planType } })
  const initial = identity('a@example.test', 'plus')
  expect(initial).toBeTruthy()
  expect(initial).not.toContain('a@example.test')
  expect(identity(' A@example.test ', 'pro')).toBe(initial)
  expect(identity('b@example.test', 'pro')).not.toBe(initial)
  expect(identity(null, 'plus')).toBeUndefined()
  expect(codexAccountIdentity({ account: null })).toBeUndefined()
  expect(codexAccountIdentity({ account: { type: 'apiKey' } })).toBe('apiKey')
})

const fakeCodex = JSON.stringify([process.execPath, '-e', `
  const readline = require('node:readline');
  const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
  const samples = [];
  const cancellations = [];
  const terminalStops = [];
  const interrupts = [];
  const writes = [];
  let terminals = [];
  let held;
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    if (!id) return;
    if (method === 'initialize') return send({ id, result: {
      fakeHome: process.env.CODEX_HOME,
      ...(params.capabilities ? { capabilities: params.capabilities, userAgent: 'qingcode-next/0.172.0' } : {}),
    } });
    if (method === 'turn/start' && params.testTurnId) {
      const threadId = params.threadId;
      const turn = { id: params.testTurnId, status: 'inProgress' };
      const completed = { method: 'turn/completed', params: { threadId, turn: { ...turn, status: params.testOutcome || 'completed' } } };
      send({ method: 'turn/started', params: { threadId, turn } });
      if (params.testEarly) send(completed);
      send({ id, result: { turn } });
      if (!params.testEarly) send(completed);
      return;
    }
    if (method === 'thread/sample') {
      samples.push(params);
      const reply = { id, result: { sourceTurnId: params.expectedTurnId, text: JSON.stringify({ suggestion: '继续跑测试' }) } };
      if (params.expectedTurnId === 'stale') { held = reply; return; }
      return send(reply);
    }
    if (method === 'thread/sample/cancel') {
      cancellations.push(params.requestId);
      if (held) { send(held); held = undefined; }
      return send({ id, result: {} });
    }
    if (method === 'test/sampleState') return send({ id, result: { samples, cancellations } });
    if (method === 'test/goal') {
      send({ method: params.goal ? 'thread/goal/updated' : 'thread/goal/cleared', params });
      return send({ id, result: {} });
    }
    if (method === 'test/terminals') {
      terminals = params.terminals;
      return send({ id, result: {} });
    }
    if (method === 'thread/backgroundTerminals/list') {
      const data = terminals.filter((terminal) => terminal.threadId === params.threadId);
      return send({ id, result: params.cursor
        ? { data: data.slice(1), nextCursor: null }
        : { data: data.slice(0, 1), nextCursor: data.length > 1 ? 'next' : null } });
    }
    if (method === 'thread/backgroundTerminals/terminate') {
      terminalStops.push(params);
      if (terminals.some((terminal) => terminal.processId === params.processId && terminal.command === 'stubborn')) return send({ id, result: { terminated: false } });
      const remaining = terminals.filter((terminal) => terminal.threadId !== params.threadId || terminal.processId !== params.processId);
      const terminated = remaining.length !== terminals.length;
      terminals = remaining;
      return send({ id, result: { terminated } });
    }
    if (method === 'test/terminalStops') return send({ id, result: terminalStops });
    if (method === 'account/read' && params.refreshToken === false) return send({ id, result: {
      account: { type: 'chatgpt', email: process.env.QN_TEST_ACCOUNT_EMAIL || 'local@example.test' }, requiresOpenaiAuth: true,
    } });
    if (method === 'plugin/installed') return send({ id, error: {
      code: -32600, message: 'Invalid request: unknown variant plugin/installed',
    } });
    if (method === 'config/mcpServer/reload') return send({ id, result: {} });
    if (params?.threadId === 'recover') {
      if (method === 'turn/start') {
        const turn = { id: params.testId, status: 'inProgress' };
        send({ method: 'turn/started', params: { threadId: 'recover', turn } });
        return send({ id, result: { turn } });
      }
      writes.push(method);
      if (method === 'turn/interrupt') {
        send({ id, result: {} });
        return setTimeout(() => send({ method: 'turn/completed', params: { threadId: 'recover',
          turn: { id: params.turnId, status: params.turnId === 'race' ? 'completed' : 'interrupted' } } }), 20);
      }
      if (method === 'thread/unsubscribe') {
        send({ id, result: { status: 'unsubscribed' } });
        return setTimeout(() => send({ method: 'thread/closed', params: { threadId: 'recover' } }), 15);
      }
      if (method === 'thread/resume' && params.model === 'new' && params.excludeTurns) {
        return send({ id, result: { thread: { id: 'recover' } } });
      }
    }
    if (method === 'test/writes') return send({ id, result: writes });
    if (params?.threadId === 'locked' && (method === 'thread/resume' || method === 'turn/start')) {
      writes.push(method);
      if (writes.length === 1 || method === 'turn/start') return send({ id, error: {
        code: -32600, message: 'thread locked already has an active writer',
      } });
      return send({ id, result: { thread: { id: params.threadId }, excludeTurns: params.excludeTurns } });
    }
    if (method === 'thread/resume' && params.historySize) {
      const history = (params.ascii ? 'a' : '历史😀').repeat(params.historySize);
      const bytes = Buffer.from(JSON.stringify({ id, result: { thread: { id: params.threadId, history } } }) + '\\n');
      const split = bytes.indexOf(Buffer.from('历')) + 1;
      return process.stdout.write(bytes.subarray(0, split), () => {
        setTimeout(() => process.stdout.write(bytes.subarray(split)), 10);
      });
    }
    if (method === 'thread/start') return send({ id, result: {
      thread: { id: 'thread', ...(params?.cwd ? { cwd: params.cwd } : {}) }, approvalPolicy: 'on-request', approvalsReviewer: 'user',
      sandbox: { type: 'workspaceWrite', writableRoots: ['/work'], networkAccess: false },
    } });
    if (method === 'turn/start' && params.measure) {
      const turn = { id: 'timed', status: 'inProgress', durationMs: null };
      send({ method: 'turn/started', params: { threadId: 'thread', turn } });
      return send({ id, result: { turn } });
    }
    if (params?.measure && (method === 'thread/read' || method === 'thread/turns/list')) {
      const turn = { id: 'timed', status: 'completed', durationMs: params.durationMs ?? null };
      return send({ id, result: method === 'thread/read' ? { thread: { id: params.threadId, turns: [turn] } } : { data: [turn] } });
    }
    if (method === 'turn/start' && params.hold) send({ method: 'turn/started', params: { threadId: 'thread' } });
    if (method === 'turn/start' && params.replyFirst) return send({ id, result: { turn: { id: 'reply-first', status: 'inProgress' } } });
    if (method === 'turn/interrupt') {
      interrupts.push(params);
      if (params.turnId === 'missing-ack') return;
      if (params.turnId === 'ack-only') return send({ id, result: {} });
      send({ method: 'turn/completed', params: { threadId: params.threadId || 'thread', turn: { id: params.turnId } } });
    }
    if (method === 'test/interrupts') return send({ id, result: interrupts });
    if (method === 'test/completed') {
      send({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: params.turnId, status: 'interrupted' } } });
      return send({ id, result: {} });
    }
    send({ id, result: params });
  });
`])

it('两个轮次之间的 active 目标阻止空闲退出，暂停或清除后释放', async () => {
  const { host, request } = harness()
  try {
    await host.open({ codexPath: fakeCodex })
    await request('1', 'test/goal', { threadId: 'one', goal: { status: 'active' } })
    expect(host.hasScheduledWork).toBe(true)
    await request('2', 'test/goal', { threadId: 'two', goal: { status: 'active' } })
    await request('3', 'test/goal', { threadId: 'two', goal: { status: 'paused' } })
    expect(host.hasScheduledWork).toBe(true)
    await request('4', 'test/goal', { threadId: 'one' })
    expect(host.hasScheduledWork).toBe(false)
  } finally {
    host.shutdown()
  }
})

it('按已完成的用户轮次走官方采样，建议可从分页历史恢复，迟到的采样被取消', async () => {
  const { host, request, broadcasts } = harness()
  const suggestions = () => broadcasts.filter((message) => message.method === PROMPT_SUGGESTION_METHOD)
  const turn = (turnId: string, fields?: Record<string, unknown>) => request(turnId, 'turn/start', {
    threadId: 'thread', clientUserMessageId: turnId, testTurnId: turnId, ...fields,
  })
  try {
    const opened = await host.open({ codexPath: fakeCodex, codexPromptSuggestions: true })
    expect(opened.initialize).toMatchObject({ capabilities: { experimentalApi: true } })
    expect(host.promptSuggestionsAvailable).toBe(true)
    await turn('early', { testEarly: true })
    await vi.waitFor(() => expect(suggestions()).toEqual([{
      method: PROMPT_SUGGESTION_METHOD, params: { threadId: 'thread', turnId: 'early', suggestion: '继续跑测试' },
    }]))
    await turn('timed')
    await vi.waitFor(() => expect(suggestions().at(-1)?.params).toMatchObject({ turnId: 'timed' }))
    const page = { threadId: 'thread', measure: true }
    const withSuggestion = { data: [expect.objectContaining({ id: 'timed', promptSuggestion: '继续跑测试' })] }
    await expect(host.requestManaged('thread/turns/list', page)).resolves.toMatchObject(withSuggestion)
    await expect(request('history', 'thread/turns/list', page)).resolves.toMatchObject({ result: withSuggestion })

    await turn('stale')
    expect(await request('poll-sample', 'test/sampleState')).toMatchObject({
      result: { samples: expect.arrayContaining([expect.objectContaining({ expectedTurnId: 'stale' })]) },
    })
    await turn('next')
    await vi.waitFor(() => expect(suggestions().at(-1)?.params).toMatchObject({ turnId: 'next' }))
    expect(suggestions().map((message) => message.params)).not.toContainEqual(expect.objectContaining({ turnId: 'stale' }))
    await turn('failed', { testOutcome: 'failed' })
    await turn('scheduled', { clientUserMessageId: undefined })
    const sample = (turnId: string) => expect.objectContaining({
      threadId: 'thread', expectedTurnId: turnId, disableMcp: true, interruptOnCancel: true,
    })
    expect(await request('samples', 'test/sampleState')).toMatchObject({
      result: { samples: ['early', 'timed', 'stale', 'next'].map(sample), cancellations: [expect.any(String)] },
    })
  } finally {
    host.shutdown()
  }
})

it.each([undefined, '0.171.0'])('默认关闭或 CLI 版本 %s 太旧时不采样', async (oldVersion) => {
  const { host, request, broadcasts } = harness()
  try {
    const opened = await host.open({
      codexPath: oldVersion ? fakeCodex.replace('0.172.0', oldVersion) : fakeCodex,
      codexPromptSuggestions: !!oldVersion,
    })
    if (!oldVersion) expect(opened.initialize).not.toHaveProperty('capabilities')
    expect(host.promptSuggestionsAvailable).toBe(false)
    await request('ordinary', 'turn/start', { threadId: 'thread', clientUserMessageId: 'u', testTurnId: 'turn' })
    expect(await request('samples', 'test/sampleState')).toMatchObject({ result: { samples: [] } })
    expect(broadcasts.some((message) => message.method === PROMPT_SUGGESTION_METHOD)).toBe(false)
  } finally {
    host.shutdown()
  }
})

it('协商后台终端后按会话同步分页快照与原始条目，并用官方进程 ID 逐项停止', async () => {
  const { host, request, broadcasts } = harness()
  const terminal = (threadId: string, processId: string, command: string, itemId?: string) => ({ threadId, processId, command, itemId })
  const task = (id: string, description: string) => ({ id, type: 'local_bash', description, startedAt: expect.any(Number) })
  const tasks = [{ ...task('1', 'pnpm test'), itemId: 'test-item' }, { ...task('2', 'pnpm build'), itemId: 'build-item' }]
  const snapshot = (threads: unknown[]) => ({
    method: 'qingcode/backgroundTasks/snapshot', params: { threads },
  })
  try {
    const opened = await host.open({ codexPath: fakeCodex, codexBackgroundTasks: true })
    expect(opened.initialize).toMatchObject({ capabilities: { experimentalApi: true } })
    expect(host.backgroundTasksAvailable).toBe(true)
    expect(host.promptSuggestionsAvailable).toBe(false)
    await request('seed', 'test/terminals', { terminals: [
      terminal('thread', '1', 'pnpm test', 'test-item'), terminal('thread', '2', 'pnpm build', 'build-item'), terminal('other', '1', 'git status'),
    ] })
    await request('turn', 'turn/start', { threadId: 'thread', testTurnId: 't1' })
    await vi.waitFor(() => expect(broadcasts).toContainEqual({
      method: 'qingcode/backgroundTasks/updated', params: { threadId: 'thread', tasks },
    }))
    expect(host.backgroundTasks).toBe(2)
    expect(host.backgroundTaskSnapshot()).toEqual(snapshot([{ threadId: 'thread', tasks }]))
    await expect(request('list', 'qingcode/backgroundTasks/list', { threadId: 'thread' })).resolves.toMatchObject({ result: { tasks } })
    await expect(request('raw-stop', 'thread/backgroundTerminals/terminate', { threadId: 'thread', processId: '2' }))
      .resolves.toMatchObject({ error: { code: -32601 } })
    await expect(request('stop', 'qingcode/backgroundTasks/stop', { threadId: 'thread', taskId: '1' })).resolves.toMatchObject({ result: {} })
    expect(host.backgroundTaskSnapshot()).toEqual(snapshot([{ threadId: 'thread', tasks: [tasks[1]] }]))
    await expect(request('stops', 'test/terminalStops')).resolves.toMatchObject({ result: [{ threadId: 'thread', processId: '1' }] })
    await expect(request('other', 'qingcode/backgroundTasks/list', { threadId: 'other' }))
      .resolves.toMatchObject({ result: { tasks: [task('1', 'git status')] } })
    // 官方接口回报未终止时，仍在列表中的任务按失败处理，已自行结束的不报错。
    await request('seed-stubborn', 'test/terminals', { terminals: [terminal('thread', '9', 'stubborn')] })
    await expect(request('stubborn', 'qingcode/backgroundTasks/stop', { threadId: 'thread', taskId: '9' })).resolves.toMatchObject({ error: { code: -32000 } })
    await expect(request('gone', 'qingcode/backgroundTasks/stop', { threadId: 'thread', taskId: '8' })).resolves.toMatchObject({ result: {} })
  } finally {
    host.shutdown()
  }
})

it.each([undefined, '0.171.0'])('没有启用后台终端或版本 %s 过旧时不开放管理接口', async (oldVersion) => {
  const { host, request } = harness()
  try {
    const opened = await host.open({
      codexPath: oldVersion ? fakeCodex.replace('0.172.0', oldVersion) : fakeCodex,
      codexBackgroundTasks: !!oldVersion,
    })
    if (!oldVersion) expect(opened.initialize).not.toHaveProperty('capabilities')
    expect(host.backgroundTasksAvailable).toBe(false)
    await expect(request('list', 'qingcode/backgroundTasks/list', { threadId: 'thread' }))
      .resolves.toMatchObject({ error: { code: -32601 } })
  } finally {
    host.shutdown()
  }
})

it('发送前等待 Git 快照，按明确的 turn/start 回执绑定轮次', async () => {
  const bind = vi.fn(async (_id: string) => {})
  let accept!: () => void
  const prepared = new Promise<void>((resolve) => { accept = resolve })
  const prepare = vi.fn(async () => { await prepared; return { bind } })
  const { host, request, broadcasts } = harness({ checkpoints: { prepare } })
  try {
    await host.open({ codexPath: fakeCodex })
    await request('1', 'thread/start', { cwd: '/work' })
    const started = request('2', 'turn/start', { threadId: 'thread', testTurnId: 'first' })
    expect(prepare).toHaveBeenCalledWith({ agent: 'codex', cwd: '/work', threadId: 'thread' })
    expect(broadcasts).toHaveLength(0)
    accept()
    await started
    expect(bind).toHaveBeenCalledWith('first')
  } finally {
    host.shutdown()
  }
})

function harness({ checkpoints, ...options }: {
  checkpoints?: import('./agentHost').AgentHostHub['checkpoints']
  extraDirs?: ProjectExtraDirs
  onRateLimits?: (response: unknown) => void
  recentUpgrade?: () => boolean
} = {}) {
  const messages: ServerMessage[] = []
  const broadcasts: Record<string, unknown>[] = []
  const logs: string[] = []
  const host = new CodexHost({
    checkpoints,
    send: (_clientId, message) => {
      encodeFrame(message)
      messages.push(message)
    },
    broadcastRecv: (_seq, message) => { broadcasts.push(message) },
    broadcastEvt: () => {},
    log: (message) => { logs.push(message) },
  }, options)
  async function request(id: string, method: string, params: Record<string, unknown> = {}) {
    host.handleClientMessage(1, { id, method, params })
    return vi.waitFor(() => {
      const message = messages.find((frame) => frame.t === 'codex.recv' && (frame.msg as { id?: string }).id === id)
      expect(message).toBeDefined()
      return (message as { msg: unknown }).msg
    })
  }
  return { host, request, messages, broadcasts, logs }
}

describe('Codex thread recovery', () => {
  it.each(['switch', 'retry', 'fork', 'race'])('coordinates %s without generating a turn', async scenario => {
    const { host, request, broadcasts } = harness()
    const threadId = 'recover'
    const mode = scenario === 'race' ? 'retry' : scenario
    try {
      await host.open({ codexPath: fakeCodex })
      if (mode !== 'switch') await request('start', 'turn/start', { threadId, testId: scenario })
      const params = { threadId, mode, model: 'new', ...(mode !== 'switch' && { turnId: scenario }) }
      const recovery = request('recover', 'qingcode/thread/recover', params)
      await expect(request('duplicate', 'qingcode/thread/recover', params)).resolves.toHaveProperty('error')
      if (scenario === 'race') await expect(recovery).resolves.toHaveProperty('error')
      else await expect(recovery).resolves.toMatchObject({ result: { threadId, reconnected: mode !== 'fork' } })
      const expected = mode === 'switch' ? [] : ['turn/interrupt']
      if (scenario === 'retry' || scenario === 'switch') expected.push('thread/unsubscribe', 'thread/resume')
      expect(await request('count', 'test/writes')).toEqual({ id: 'count', result: expected })
      expect(broadcasts.some(msg => msg.method === 'thread/closed')).toBe(false)
    } finally {
      host.shutdown()
    }
  })
})

describe('升级后等待旧 Codex 释放对话', () => {
  const params = { threadId: 'locked', excludeTurns: true }
  const conflict = { error: { code: -32600, message: 'thread locked already has an active writer' } }

  it('只重试按 ID 恢复，原始回包只交付一次，不重发用户输入', async () => {
    const { host, request, messages } = harness({ recentUpgrade: () => true })
    try {
      await host.open({ codexPath: fakeCodex })
      await expect(request('resume', 'thread/resume', params)).resolves.toEqual({
        id: 'resume', result: { thread: { id: 'locked' }, excludeTurns: true },
      })
      await expect(request('send', 'turn/start', { threadId: 'locked', input: [] })).resolves.toMatchObject(conflict)
      await expect(request('count', 'test/writes')).resolves.toMatchObject({
        result: ['thread/resume', 'thread/resume', 'turn/start'],
      })
      expect(messages).toHaveLength(3)
    } finally {
      host.shutdown()
    }
  })

  it('平时直接返回占用错误', async () => {
    const { host, request } = harness()
    try {
      await host.open({ codexPath: fakeCodex })
      await expect(request('resume', 'thread/resume', params)).resolves.toMatchObject(conflict)
    } finally {
      host.shutdown()
    }
  })

  it.each(['超时', '断开'])('等待时%s，不再恢复旧会话', async (outcome) => {
    const recentUpgrade = vi.fn(() => true)
    const { host, request, messages } = harness({ recentUpgrade })
    try {
      await host.open({ codexPath: fakeCodex })
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      host.handleClientMessage(1, { id: 'resume', method: 'thread/resume', params })
      // 同一管道的下一条回复到达时，恢复请求已经进入退避等待。
      await request('barrier', 'test/writes')
      expect(recentUpgrade).toHaveBeenCalled()
      if (outcome === '断开') host.detach(1)
      else vi.setSystemTime(Date.now() + 21_000)
      await vi.advanceTimersByTimeAsync(500)
      vi.useRealTimers()
      if (outcome === '断开') expect(messages).toHaveLength(1)
      else expect(messages[1]).toMatchObject({ msg: { id: 'resume', ...conflict } })
      await expect(request('count', 'test/writes')).resolves.toMatchObject({ result: ['thread/resume'] })
    } finally {
      vi.useRealTimers()
      host.shutdown()
    }
  })
})

it('客户端读取额度的结果会通知 daemon，daemon 自己的读取和其他响应不通知', async () => {
  const onRateLimits = vi.fn()
  const { host, request } = harness({ onRateLimits })
  const limits = { rateLimitResetCredits: { availableCount: 0, credits: [] } }
  try {
    await host.open({ codexPath: fakeCodex })
    await host.requestManaged('account/rateLimits/read', limits)
    await request('other', 'test/echo', { rateLimits: {} })
    expect(onRateLimits).not.toHaveBeenCalled()
    await request('limits', 'account/rateLimits/read', limits)
    expect(onRateLimits.mock.calls).toEqual([[limits]])
  } finally {
    host.shutdown()
  }
})

it('Codex 在停止回执丢失时使用本轮完成事件，合并重复请求', async () => {
  const { host, request, messages } = harness()
  const params = { threadId: 'thread', turnId: 'missing-ack' }
  try {
    await host.open({ codexPath: fakeCodex })
    const stop = request('stop', 'turn/interrupt', params)
    const duplicate = request('duplicate', 'turn/interrupt', params)
    await expect(request('verify', 'test/interrupts')).resolves.toMatchObject({ result: [params] })
    await request('elsewhere', 'test/completed', { ...params, threadId: 'other' })
    expect(messages.find((frame) => frame.t === 'codex.recv' && (frame.msg as { id: string }).id === 'stop')).toBeUndefined()
    await request('done', 'test/completed', params)
    await expect(stop).resolves.toMatchObject({ result: {} })
    await expect(duplicate).resolves.toMatchObject({ result: {} })
  } finally {
    host.shutdown()
  }
})

it('Codex 收到回执却没有轮次结束时，超时提示重试并保留 app-server', async () => {
  const { host, request, messages } = harness()
  try {
    await host.open({ codexPath: fakeCodex })
    const pid = host.status().pid
    const params = { threadId: 'thread', turnId: 'ack-only' }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    host.handleClientMessage(1, { id: 'stop', method: 'turn/interrupt', params })
    await expect(request('verify', 'test/interrupts')).resolves.toMatchObject({ result: [params] })
    const stopReply = () => messages.find((frame) => frame.t === 'codex.recv' && (frame.msg as { id: string }).id === 'stop')
    expect(stopReply()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(10_000)
    vi.useRealTimers()
    expect(stopReply()).toMatchObject({ msg: { error: { code: -32000, message: '未确认当前一轮已停止，请检查对话后重试' } } })
    // 定时器到期只结算请求，共用的 Codex 进程仍能处理同一对话的重试。
    expect(host.status()).toMatchObject({ running: true, pid })
    host.handleClientMessage(1, { id: 'retry', method: 'turn/interrupt', params })
    await expect(request('verify-retry', 'test/interrupts')).resolves.toMatchObject({ result: [params, params] })
  } finally {
    vi.useRealTimers()
    host.shutdown()
  }
})

it('Codex 重连接到旧客户端的空轮次 ID 时使用 daemon 已确认的当前轮次', async () => {
  const { host, request } = harness()
  try {
    await host.open({ codexPath: fakeCodex })
    await request('start', 'turn/start', { threadId: 'thread', replyFirst: true })
    await expect(request('stop', 'turn/interrupt', { threadId: 'thread', turnId: '' })).resolves.toMatchObject({ result: {} })
    await expect(request('verify', 'test/interrupts')).resolves.toMatchObject({ result: [{ threadId: 'thread', turnId: 'reply-first' }] })
  } finally {
    host.shutdown()
  }
})

it('握手使用产品名和固定版本，子进程 stderr 只记录固定摘要', async () => {
  const { host, logs } = harness()
  const codexPath = JSON.stringify([process.execPath, '-e', `
    const readline = require('node:readline');
    process.stderr.write('synthetic stderr marker\\n');
    readline.createInterface({ input: process.stdin }).on('line', (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') process.stdout.write(JSON.stringify({ id, result: params }) + '\\n');
    });
  `])
  try {
    const opened = await host.open({ codexPath })
    expect(opened.initialize).toMatchObject({
      clientInfo: { name: 'qingcode-next', title: 'QingCode', version: '0.0.0' },
    })
    await vi.waitFor(() => expect(logs).toContain('codex app-server 有诊断输出'))
    expect(logs.join('\n')).not.toContain('synthetic stderr marker')
  } finally {
    host.shutdown()
  }
})

describe('codex 退出原因', () => {
  it('找不到命令时提示安装或指定路径', () => {
    expect(describeCodexExit(null, 'spawn codex ENOENT')).toContain('未找到 codex 命令')
  })
  it('其它启动失败与非零退出码都带上原因', () => {
    expect(describeCodexExit(null, 'spawn EACCES')).toBe('codex 启动失败: spawn EACCES')
    expect(describeCodexExit(1, null)).toBe('codex app-server 已退出（退出码 1）')
    expect(describeCodexExit(null, null)).toBe('codex app-server 已退出')
  })
})

it('管理历史读取不拉起进程，已打开时经现有握手读取公开分页', async () => {
  const { host } = harness()
  const params = { threadId: 't', cursor: null, limit: 8, sortDirection: 'asc', itemsView: 'full' }
  await expect(host.requestManaged('thread/turns/list', params)).rejects.toMatchObject({ code: 'agent_unavailable' })
  expect(host.status().running).toBe(false)
  try {
    await host.open({ codexPath: fakeCodex })
    await expect(host.requestManaged('thread/turns/list', params)).resolves.toEqual(params)
  } finally {
    host.shutdown()
  }
})

it('认证查询复用同一配置的 Codex 进程，明确关闭 token 刷新', async () => {
  const { host, messages } = harness()
  expect(host.readAuthStatus(fakeCodex, undefined)).toBeUndefined()
  try {
    await host.open({ codexPath: fakeCodex })
    expect(host.readAuthStatus('other-codex', undefined)).toBeUndefined()
    await expect(host.readAuthStatus(fakeCodex, undefined)).resolves.toBe('loggedIn')
    await expect(host.readDisplayAccount(fakeCodex, undefined)).resolves.toMatchObject({
      raw: { account: { type: 'chatgpt', email: 'local@example.test' } }, outOfSync: false,
    })
    vi.stubEnv('QN_TEST_ACCOUNT_EMAIL', 'second@example.test')
    const [display, change] = await Promise.all([host.readDisplayAccount(fakeCodex, undefined), host.checkAccount()])
    expect(display).toMatchObject({ raw: { account: { email: 'second@example.test' } }, outOfSync: true })
    expect(change.state).toBe('changed')
    expect(messages).toEqual([])
  } finally {
    vi.unstubAllEnvs()
    host.shutdown()
  }
})

it('旧 Codex 遇到未知插件方法时返回可降级的安全错误', async () => {
  const { host, messages } = harness()
  try {
    await host.open({ codexPath: fakeCodex })
    await expect(host.listInstalledPlugins(undefined)).rejects.toMatchObject({
      code: 'agent_method_unsupported', message: '当前 Codex 版本不支持此操作',
    })
    expect(messages).toEqual([])
  } finally {
    host.shutdown()
  }
})

describe('Codex 历史回包', () => {
  it('客户端实时、回放和重新打开收到同一个轮次用时，官方历史用时优先', async () => {
    const { host, request, messages, broadcasts } = harness()
    try {
      await host.open({ codexPath: fakeCodex })
      await request('start-timed', 'turn/start', { threadId: 'thread', measure: true })
      await request('finish-timed', 'turn/interrupt', { threadId: 'thread', turnId: 'timed' })
      const completed = broadcasts.find((message) => message.method === 'turn/completed')
      expect(completed).toMatchObject({ params: { turn: { id: 'timed', durationMs: expect.any(Number) } } })
      const { durationMs } = (completed?.params as { turn: { durationMs: number } }).turn

      host.attach(2, 0)
      expect(messages).toContainEqual(expect.objectContaining({ t: 'codex.recv', msg: completed }))
      const params = { threadId: 'thread', measure: true }
      await expect(request('reload', 'thread/read', params)).resolves.toMatchObject({ result: { thread: { turns: [{ durationMs }] } } })
      await expect(request('paged', 'thread/turns/list', params)).resolves.toMatchObject({ result: { data: [{ durationMs }] } })
      await expect(request('other-thread', 'thread/turns/list', { ...params, threadId: 'other' })).resolves
        .toMatchObject({ result: { data: [{ durationMs: null }] } })
      await expect(request('official', 'thread/turns/list', { ...params, durationMs: 4200 })).resolves
        .toMatchObject({ result: { data: [{ durationMs: 4200 }] } })
    } finally {
      host.shutdown()
    }
  })

  it('接收大于 1 MiB 的历史并保留跨 stdout 分块的 UTF-8 字符', async () => {
    const { host, request } = harness()
    try {
      await host.open({ codexPath: fakeCodex })
      const result = await request('history', 'thread/resume', { threadId: 'thread', historySize: 300_000 })
      expect(result).toMatchObject({ result: { thread: { id: 'thread' } } })
      const { history } = (result as { result: { thread: { history: string } } }).result.thread
      expect(history.length).toBe(1_200_000)
      expect(history.startsWith('历史😀')).toBe(true)
      expect(history.includes('\ufffd')).toBe(false)
    } finally {
      host.shutdown()
    }
  })

  it.each([
    { historySize: Math.ceil(MAX_FRAME_BYTES / 10) },
    { historySize: MAX_FRAME_BYTES, ascii: true },
  ])('历史超过协议帧时返回明确错误，后续请求仍可用（%j）', async (params) => {
    const { host, request } = harness()
    try {
      await host.open({ codexPath: fakeCodex })
      await expect(request('large', 'thread/resume', {
        threadId: 'thread', ...params,
      })).resolves.toMatchObject({ error: { message: '对话数据超过传输大小上限', data: 'response_too_large' } })
      await expect(request('next', 'thread/read', { threadId: 'thread' })).resolves.toHaveProperty('result.threadId', 'thread')
    } finally {
      host.shutdown()
    }
  })
})

describe('Codex 权限覆盖', () => {
  it('原样向 Codex 发送 v2 覆盖项，普通发送恢复原会话权限', async () => {
    const { host, request } = harness()
    try {
      await host.open({ codexPath: fakeCodex })
      const original = { threadId: 'thread', input: [] }
      const sandboxPolicy = { type: 'dangerFullAccess' }
      const fullAccess = { ...original, approvalPolicy: 'never', sandboxPolicy }
      const managed = { ...fullAccess, qingcodeAccessOverride: true }
      expect(await request('unloaded', 'turn/start', managed)).toHaveProperty('error.code', -32602)
      await request('thread', 'thread/start')
      expect(await request('original', 'turn/start', original)).toEqual({ id: 'original', result: original })
      expect(await request('full', 'turn/start', managed)).toEqual({ id: 'full', result: fullAccess })
      expect(await request('reset', 'turn/start', original)).toMatchObject({
        result: {
          ...original,
          approvalPolicy: 'on-request',
          approvalsReviewer: 'user',
          sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/work'], networkAccess: false },
        },
      })
    } finally {
      host.shutdown()
    }
  })
})

describe('Codex 项目附加目录', () => {
  it('并入可写范围、列出附加目录技能、补充选中技能的阅读提示，清除后恢复原权限', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'qn-codex-extra-'))
    const project = path.join(root, 'project')
    const extra = path.join(root, 'extra')
    const skill = path.join(extra, '.agents', 'skills', 'deploy', 'SKILL.md')
    mkdirSync(project)
    mkdirSync(path.dirname(skill), { recursive: true })
    const extraDirs = new ProjectExtraDirs()
    extraDirs.set([{ cwd: project, dirs: [extra, path.join(root, 'missing')] }])
    const { host, request } = harness({ extraDirs })
    try {
      await host.open({ codexPath: fakeCodex })
      await request('thread', 'thread/start', { cwd: project })
      const input = [{ type: 'skill', name: 'deploy', path: skill }]
      const turn = await request('turn', 'turn/start', { threadId: 'thread', input })
      expect(turn).toMatchObject({ result: {
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/work', extra] },
        input: [input[0], { type: 'text', text: expect.stringContaining(skill), text_elements: [] }],
      } })
      expect(await request('skills', 'skills/list', { cwds: [project] })).toMatchObject({ result: { cwds: [project, extra] } })
      const resumed = await request('resume', 'thread/resume', { threadId: 'thread' })
      expect(resumed).toHaveProperty('result.developerInstructions', expect.stringContaining(extra))
      extraDirs.set([{ cwd: project, dirs: [] }])
      expect(await request('plain', 'turn/start', { threadId: 'thread', input: [] })).toMatchObject({ result: {
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/work'] },
      } })
    } finally {
      host.shutdown()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('Agent 配置目录', () => {
  it('只接受目标主机上的非空绝对路径', () => {
    expect(parseAgentConfigDir(undefined, 'CODEX_HOME')).toBeUndefined()
    expect(parseAgentConfigDir(' /tmp/my config ', 'CODEX_HOME', 'linux')).toBe('/tmp/my config')
    expect(parseAgentConfigDir('C:\\Work\\config', 'CLAUDE_CONFIG_DIR', 'win32')).toBe('C:\\Work\\config')
    expect(parseAgentConfigDir('\\\\server\\share\\config', 'CODEX_HOME', 'win32')).toBe('\\\\server\\share\\config')
    expect(() => parseAgentConfigDir('C:relative', 'CODEX_HOME', 'win32')).toThrow('绝对路径')
    expect(() => parseAgentConfigDir('\\relative', 'CODEX_HOME', 'win32')).toThrow('绝对路径')
    for (const bad of ['', '  ', '~/config', '/tmp/\0', 12, null]) {
      expect(() => parseAgentConfigDir(bad, 'CODEX_HOME', 'linux')).toThrow('绝对路径')
    }
  })

  it('环境覆盖只影响指定 Agent 子进程的配置变量', () => {
    const original = { Path: 'path', Codex_Home: 'old', CLAUDE_CONFIG_DIR: 'elsewhere' }
    expect(agentConfigEnv(original, 'CODEX_HOME', 'new', 'win32')).toEqual({
      Path: 'path', CODEX_HOME: 'new', CLAUDE_CONFIG_DIR: 'elsewhere',
    })
    expect(agentConfigEnv(original, 'CODEX_HOME', undefined, 'win32')).toEqual(original)
    expect(original.Codex_Home).toBe('old')
  })

  it('同目录继续复用，活动轮次拒绝切换，结束后可重启和清空覆盖', async () => {
    const { host, request, messages } = harness()
    const inherited = path.resolve('inherited-config')
    const previous = path.resolve('previous-config')
    const requested = path.resolve('requested-config')
    vi.stubEnv('CODEX_HOME', inherited)
    try {
      expect((await host.open({ codexPath: fakeCodex, codexHome: previous })).initialize).toEqual({ fakeHome: previous })
      const firstPid = host.status().pid
      await host.open({ codexHome: previous })
      expect(host.status().pid).toBe(firstPid)
      await request('run', 'turn/start', { threadId: 'thread', input: [], hold: true })
      expect(host.activeTurns).toBe(1)
      await expect(host.open({ codexPath: fakeCodex, codexHome: requested })).rejects.toMatchObject({ code: 'config_dir_busy' })
      expect(host.status().pid).toBe(firstPid)
      await request('stop', 'turn/interrupt')
      await request('early-reply', 'turn/start', { threadId: 'thread', input: [], replyFirst: true })
      expect(host.activeTurns).toBe(0)
      await expect(host.open({ codexPath: fakeCodex, codexHome: requested })).rejects.toMatchObject({ code: 'config_dir_busy' })
      await request('stop-early-reply', 'turn/interrupt', { turnId: 'reply-first' })
      const priorSeq = host.lastSeq
      expect(priorSeq).toBeGreaterThan(0)
      expect((await host.open({ codexPath: fakeCodex, codexHome: requested })).initialize).toEqual({ fakeHome: requested })
      expect(host.status().pid).not.toBe(firstPid)
      messages.length = 0
      expect(host.attach(1, 0).lastSeq).toBe(priorSeq)
      expect(messages).toEqual([])
      expect((await host.open({ codexPath: fakeCodex })).initialize).toEqual({ fakeHome: inherited })
      expect(process.env.CODEX_HOME).toBe(inherited)
    } finally {
      host.shutdown()
      vi.unstubAllEnvs()
    }
  })
})

it('经管理入口重载 MCP 配置，活动轮次和不同配置目录都会拦截', async () => {
  const { host, request } = harness()
  const current = path.resolve('mcp-test-config')
  try {
    await expect(host.reloadMcp(undefined)).rejects.toMatchObject({ code: 'agent_unavailable' })
    await host.open({ codexPath: fakeCodex, codexHome: current })
    await expect(request('raw-reload', 'config/mcpServer/reload')).resolves.toMatchObject({ error: { data: 'forbidden' } })
    expect(() => host.reloadMcp(path.resolve('other-config'))).toThrowError(expect.objectContaining({ code: 'config_dir_busy' }))
    const starting = request('pending-turn', 'turn/start', { threadId: 'thread', input: [], replyFirst: true })
    expect(() => host.reloadMcp(current)).toThrowError(expect.objectContaining({ code: 'agent_busy' }))
    await starting
    expect(() => host.reloadMcp(current)).toThrowError(expect.objectContaining({ code: 'agent_busy' }))
    await request('finish', 'turn/interrupt', { turnId: 'reply-first' })
    const reload = host.reloadMcp(current)
    expect(host.reloadMcp(current)).toBe(reload)
    await expect(reload).resolves.toEqual({})
  } finally {
    host.shutdown()
  }
})

it('终端转对话：thread/list 与 thread/fork 原样转发给官方 app-server', async () => {
  const { host, request } = harness()
  try {
    await host.open({ codexPath: fakeCodex })
    // Codex CLI 在终端里自行生成 thread id 并写入官方 rollout；daemon 只负责透传，
    // 会话的可见性与分支完全由官方 thread/list、thread/fork 处理，不解析私有存储。
    const listParams = { cwd: '/work/demo', limit: 20 }
    expect(await request('term-list', 'thread/list', listParams)).toMatchObject({ result: listParams })
    const forkParams = { threadId: 'cli-generated-thread-id' }
    expect(await request('term-fork', 'thread/fork', forkParams)).toMatchObject({ result: forkParams })
  } finally {
    host.shutdown()
  }
})
