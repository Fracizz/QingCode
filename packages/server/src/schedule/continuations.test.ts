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
    return { service, receive, issued, send, sends, get, enable, cancel, changed, detach, runner, open, events }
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

  it('确认后重置时间暂时未知，其他配置不能补齐，同配置恢复时间后仍须重新确认', () => {
    const h = setup('codex')
    h.issued('first')
    h.enable()
    const quota = (resetsAt: number | null) => ({ method: 'account/rateLimits/updated',
      params: { rateLimits: { primary: { usedPercent: 100, resetsAt } } } })
    h.receive(quota(null))
    expect(h.get()).toMatchObject({ status: 'available', resetsAt: null, sendAt: null })
    h.events.receive('codex', quota(RESET / 1000), { codexHome: path.join(cwd, 'other') })
    expect(() => h.enable()).toThrow()
    h.receive(quota(RESET / 1000))
    expect(h.get()).toMatchObject({ status: 'available', resetsAt: RESET, sendAt: SEND_AT })
    expect(h.service.keepAlive).toBe(false)
  })

  it('错误与轮次结束之间的额度更新也以最晚的耗尽窗口为准', () => {
    const { receive, get } = setup('codex')
    const error = { codexErrorInfo: 'usageLimitExceeded' }
    const turn = { id: 'rejected' }
    const quota = (at: number) => receive({ method: 'account/rateLimits/updated',
      params: { rateLimits: { primary: { usedPercent: 100, resetsAt: at / 1000 } } } })
    receive({ method: 'turn/started', params: { threadId: THREAD, turn } })
    quota(RESET)
    receive({ method: 'error', params: { threadId: THREAD, turnId: turn.id, willRetry: false, error } })
    quota(RESET + 60_000)
    quota(RESET)
    receive({ method: 'turn/completed', params: { threadId: THREAD, turn: { ...turn, status: 'failed', error } } })
    expect(get()).toMatchObject({ status: 'available', resetsAt: RESET + 60_000 })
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

  it('同配置后续用尽的窗口推迟重置，重启后也必须按新时间重新确认', async () => {
    const h = setup('codex')
    h.issued('first')
    h.enable()
    const later = RESET + 3_600_000
    const quota = (usedPercent: number, resetsAt: number) => ({
      method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent, resetsAt: resetsAt / 1000 } } },
    })
    h.receive(quota(90, later))
    h.receive(quota(100, RESET - 1000))
    h.events.receive('codex', quota(100, later), { codexHome: path.join(cwd, 'other') })
    expect(h.get()).toMatchObject({ status: 'scheduled', resetsAt: RESET })
    h.receive(quota(100, later))
    expect(h.get()).toMatchObject({ status: 'available', resetsAt: later, sendAt: later + 30_000 })
    expect(() => h.enable()).toThrow()
    h.service.stop()
    const restarted = setup('codex')
    await vi.advanceTimersByTimeAsync(SEND_AT - NOW)
    expect(restarted.sends()).toHaveLength(0)
    restarted.enable('first', later)
    await vi.advanceTimersByTimeAsync(later - RESET)
    expect(restarted.sends()).toHaveLength(1)
    restarted.receive(quota(100, later + 60_000))
    expect(restarted.get().status).toBe('sent')
  })

  it.each(['取消', '撤销信任', '归档', '未知重置时间', '推迟重置'])('宿主启动中%s，不再发送旧的继续', async (action) => {
    const h = setup('codex')
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    h.open.mockImplementationOnce(async () => { await gate; return { initialize: null, lastSeq: 0 } })
    h.issued('first')
    h.enable()
    await vi.advanceTimersByTimeAsync(SEND_AT - NOW)
    expect(h.get().status).toBe('sending')
    if (action === '取消') h.cancel()
    else if (action === '撤销信任') h.service.request('schedule.pauseProject', { cwd })
    else if (action === '归档') h.receive({ method: 'thread/archived', params: { threadId: THREAD } })
    else h.receive({ method: 'account/rateLimits/updated', params: { rateLimits: {
      primary: { usedPercent: 100, resetsAt: action === '推迟重置' ? (RESET + 3600_000) / 1000 : null },
    } } })
    release()
    await vi.advanceTimersByTimeAsync(3600_000)
    expect(h.sends()).toHaveLength(0)
    expect(h.runner.busy).toBe(false)
    if (action === '未知重置时间') expect(h.get()).toMatchObject({ status: 'available', sendAt: null })
    else if (action === '推迟重置') expect(h.get()).toMatchObject({ status: 'available', resetsAt: RESET + 3600_000 })
    else expect(h.get().status).toBe('cancelled')
  })

  it.skipIf(process.platform === 'win32')('移除遗留 Windows 项目时，即使没有普通任务也取消对应续发', () => {
    const first = setup('codex')
    first.issued('first')
    first.enable()
    first.service.stop()
    const file = path.join(cwd, 'schedules.json')
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
    stored.continuations[0].cwd = stored.continuations[0].realCwd = 'D:\\code\\EcoPaste'
    fs.writeFileSync(file, JSON.stringify(stored))

    const resumed = setup('codex')
    resumed.service.request('schedule.pauseProject', { cwd: 'd:/code/other' })
    expect(resumed.get().status).toBe('scheduled')
    expect(resumed.service.request('schedule.pauseProject', { cwd: 'd:/code/ecopaste' })).toEqual({ paused: 0 })
    expect(resumed.get().status).toBe('cancelled')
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
