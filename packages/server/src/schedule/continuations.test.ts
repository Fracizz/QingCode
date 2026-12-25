import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LIMIT_CONTINUATION_PROMPT, type LimitContinuation } from '@qn/protocol'
import type { AgentHost } from '../agentHost'
import { LimitEvents } from './limitEvents'
import { ScheduleRunner } from './runner'
import { ScheduleService } from './service'

const NOW = Date.parse('2026-11-27T08:00:00Z')
const RESET = NOW + 60_000
const SEND_AT = RESET + 30_000
const THREAD = 'existing-thread'
type LimitedAgent = 'codex' | 'claude'
type Json = Record<string, unknown>

describe('限额重置后单次继续', () => {
  let cwd: string
  let cleanUp: (() => void) | undefined

  function setup(agent: LimitedAgent, busy = () => false, acknowledge = true) {
    const changed = vi.fn()
    const open = vi.fn(async () => ({ initialize: null, lastSeq: 0 }))
    const detach = vi.fn()
    const receive = (msg: Json) => {
      runner.receive(agent, msg)
      events.receive(agent, msg, {})
    }
    const send = vi.fn((_client: number, msg: { id: number; method: string; params: Json }) => {
      if (msg.method === 'thread/read' || msg.method === 'thread/resume') {
        runner.receiveResponse(agent, { id: msg.id, result: {
          thread: { id: THREAD, cwd, ephemeral: false, status: { type: 'idle' } },
        } })
      } else if (msg.method === 'turn/start') {
        receive({ method: 'turn/started', params: { threadId: THREAD, turn: { id: 'second' } } })
        if (acknowledge) runner.receiveResponse(agent, { id: msg.id, result: { turn: { id: 'second', status: 'inProgress' } } })
      }
    })
    const host = { open, handleClientMessage: send, detach, activeTurns: 0, hasPendingTurns: false } as unknown as AgentHost
    const runner = new ScheduleRunner({ codex: host, claude: host, pi: host })
    const service = new ScheduleService(cwd, runner, vi.fn(), vi.fn(), undefined, Date.now, { changed, busy })
    const events = new LimitEvents(service)
    const issued = (id: string, reset = RESET, replayStart = false) => {
      const threadId = THREAD
      receive({ method: 'turn/started', params: { threadId, turn: { id } } })
      const snapshot = { rateLimitReachedType: 'usage_limit', ...(reset ? { rejectionResetsAt: reset / 1000 } : {}) }
      if (agent === 'claude') events.rejected(agent, threadId, id, snapshot)
      else receive({ method: 'account/rateLimits/updated', params: { rateLimits: snapshot } })
      receive({ method: 'turn/completed', params: { threadId, turn: {
        id, status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' },
      } } })
      if (replayStart) receive({ method: 'turn/started', params: { threadId, turn: { id } } })
    }
    const get = () => service.request('schedule.continuation.get', { agent, threadId: THREAD }) as LimitContinuation
    const enable = (id = 'first', reset = RESET) => service.request('schedule.continuation.enable', {
      agent, threadId: THREAD, turnId: id, resetsAt: reset, cwd,
    })
    const cancel = (id = 'first') => service.request('schedule.continuation.cancel', { agent, threadId: THREAD, turnId: id })
    const sends = () => send.mock.calls.filter(([, request]) => request.method === 'turn/start')
    cleanUp = () => { service.stop(); runner.stop(); runner.exited(agent) }
    return { service, receive, issued, send, sends, get, enable, cancel, changed, detach, runner }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'qn-limit-')))
  })
  afterEach(() => {
    cleanUp?.()
    vi.useRealTimers()
    fs.rmSync(cwd, { recursive: true, force: true })
  })

  it.each(['codex', 'claude'] as const)('%s 的官方事件关联当前轮次，断开客户端后正好发送一次', async (agent) => {
    const { get, enable, issued, service, sends, detach, receive, changed } = setup(agent)
    issued('first')
    expect(get()).toEqual({ turnId: 'first', resetsAt: RESET, sendAt: SEND_AT, status: 'available' })
    expect(service.keepAlive).toBe(false)
    expect(enable()).toMatchObject({ status: 'scheduled' })
    expect(enable()).toMatchObject({ status: 'scheduled' })
    issued('first', RESET, true)
    expect(get().status).toBe('scheduled')
    expect(service.keepAlive).toBe(true)
    detach(1)
    await vi.advanceTimersByTimeAsync(SEND_AT - NOW - 1)
    expect(sends()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(sends()).toHaveLength(1)
    expect(sends()[0]![1].params).toMatchObject({
      threadId: THREAD, input: [{ type: 'text', text: LIMIT_CONTINUATION_PROMPT }],
    })
    receive({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: 'second', status: 'completed' } } })
    expect(get().status).toBe('sent')
    expect(changed).toHaveBeenCalledWith({ agent, threadId: THREAD })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sends()).toHaveLength(1)
  })

  it('拒绝重复开启、手动继续、配置切换和跨端取消都撤销等待中的授权', async () => {
    const { get, enable, cancel, issued, service, sends } = setup('codex')
    issued('first')
    enable()
    expect(cancel()).toMatchObject({ status: 'cancelled' })
    expect(() => enable()).toThrow()
    issued('manual')
    enable('manual')
    service.cancelConversation('codex', THREAD)
    expect(get().status).toBe('cancelled')
    issued('profile')
    enable('profile')
    service.cancelProfile('codex', { codexHome: path.join(cwd, 'another-profile') })
    expect(get().status).toBe('cancelled')
    await vi.advanceTimersByTimeAsync(SEND_AT - NOW + 1)
    expect(sends()).toHaveLength(0)
  })

  it('没有官方重置时间或未明确开启时保持原行为', async () => {
    const { get, enable, issued, sends } = setup('codex')
    issued('unknown', 0)
    expect(get()).toMatchObject({ resetsAt: null, sendAt: null, status: 'available' })
    expect(() => enable('unknown', 0)).toThrow()
    issued('known')
    await vi.advanceTimersByTimeAsync(SEND_AT - NOW + 1)
    expect(sends()).toHaveLength(0)
  })

  it('官方额度快照晚到时只补充重置时间，仍由用户确认', () => {
    const { get, enable, issued, receive, sends } = setup('codex')
    issued('first', 0)
    receive({ method: 'account/rateLimits/updated', params: { rateLimits: {
      rateLimitReachedType: 'usage_limit', primary: { usedPercent: 100, resetsAt: RESET / 1000 },
    } } })
    expect(get()).toMatchObject({ status: 'available', resetsAt: RESET })
    expect(sends()).toHaveLength(0)
    expect(enable()).toMatchObject({ status: 'scheduled' })
  })

  it('再次限额显示新时间并要求重新开启，不能沿用旧授权', async () => {
    const { get, enable, issued, sends } = setup('codex')
    issued('first')
    enable()
    await vi.advanceTimersByTimeAsync(SEND_AT - NOW)
    issued('second', RESET + 600_000)
    expect(get()).toMatchObject({ turnId: 'second', status: 'available', resetsAt: RESET + 600_000 })
    expect(() => enable()).toThrow()
    await vi.advanceTimersByTimeAsync(610_000)
    expect(sends()).toHaveLength(1)
  })

  it('重启保留等待，恢复后错过的安排与结果未知的发送都不会再发', async () => {
    const first = setup('claude')
    first.issued('first')
    first.enable()
    first.service.stop()
    const resumed = setup('claude', undefined, false)
    expect(resumed.get().status).toBe('scheduled')
    await vi.advanceTimersByTimeAsync(SEND_AT - NOW)
    expect(resumed.get().status).toBe('sending')
    resumed.service.stop()
    const afterSend = setup('claude')
    expect(afterSend.get().status).toBe('unknown')
    expect(afterSend.sends()).toHaveLength(0)
    afterSend.issued('late', SEND_AT + 60_000)
    afterSend.enable('late', SEND_AT + 60_000)
    afterSend.service.stop()
    vi.setSystemTime(SEND_AT + 90_000 + 12 * 60 * 60_000)
    const late = setup('claude')
    await vi.advanceTimersByTimeAsync(1)
    expect(late.get().status).toBe('missed')
    expect(late.sends()).toHaveLength(0)
    resumed.runner.exited('claude')
  })

  it('到点等待审批或提问结束，空闲后再发送', async () => {
    let blocked = true
    const { get, enable, issued, sends } = setup('codex', () => blocked)
    issued('first')
    enable()
    await vi.advanceTimersByTimeAsync(SEND_AT - NOW)
    expect(sends()).toHaveLength(0)
    expect(get().status).toBe('scheduled')
    blocked = false
    await vi.advanceTimersByTimeAsync(5000)
    expect(sends()).toHaveLength(1)
  })
})
