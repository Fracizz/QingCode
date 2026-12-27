import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScheduleInput, ScheduleRun, ScheduleSummary } from '@qn/protocol'
import type { AgentHost } from '../agentHost'
import { ScheduleRunner, type ScheduledExecution } from './runner'
import { ScheduleService } from './service'

const AT = Date.parse('2026-11-27T09:00:00Z')
const GRACE = 12 * 60 * 60_000

describe('单次定时发送', () => {
  let cwd: string
  let service: ScheduleService
  let busy: boolean
  const start = vi.fn<(execution: ScheduledExecution) => void>()
  const runner = { get busy() { return busy }, start, stop: vi.fn() }
  const restart = () => {
    service?.stop()
    service = new ScheduleService(cwd, runner, vi.fn(), vi.fn())
  }
  const save = (input: Partial<ScheduleInput> = {}) => service.request('schedule.upsert', {
    cwd, name: 'Send later', prompt: 'Run the tests', agent: 'codex', threadId: 'thread', chatSend: true, enabled: true,
    cadence: { frequency: 'once', date: '2026-11-27', time: '09:00', timeZone: 'UTC' },
    ...input,
  }) as ScheduleSummary
  const tasks = () => service.request('schedule.list', { cwd }) as ScheduleSummary[]
  const runs = (id: string) => service.request('schedule.runs', { cwd, id }) as ScheduleRun[]

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(AT - 15_000)
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-once-'))
    start.mockReset()
    busy = false
    restart()
  })

  afterEach(() => {
    service.stop()
    vi.useRealTimers()
    fs.rmSync(cwd, { recursive: true, force: true })
  })

  it('替换同一对话的提示词，在目标忙和对话忙时等待，空闲后只发送一次', async () => {
    const first = save()
    const task = save({ prompt: 'Only send the latest' })
    expect(task.id).toBe(first.id)
    expect(tasks()).toHaveLength(1)
    busy = true
    await vi.advanceTimersByTimeAsync(15_000)
    expect(start).not.toHaveBeenCalled()
    expect(tasks()[0]).toMatchObject({ nextRunAt: AT, waitingForIdle: true })
    busy = false
    start.mockImplementationOnce((execution) => execution.update({ status: 'skipped', reason: 'threadBusy' }))
    await vi.advanceTimersByTimeAsync(5000)
    expect(runs(task.id)).toEqual([])
    await vi.advanceTimersByTimeAsync(5000)
    const delivery = start.mock.lastCall![0]
    expect(delivery).toMatchObject({ prompt: 'Only send the latest', continueThreadId: 'thread' })
    delivery.update({ status: 'succeeded', threadId: 'thread' })
    expect(tasks()[0]).toMatchObject({ enabled: false, nextRunAt: null })
    expect(runs(task.id)).toMatchObject([{ status: 'succeeded', scheduledAt: AT }])
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(start).toHaveBeenCalledTimes(2)
  })

  it('重启在十二小时内补发，已登记但回执未知的记录不会重发', async () => {
    const task = save()
    service.stop()
    vi.setSystemTime(AT + 60 * 60_000)
    restart()
    await vi.advanceTimersByTimeAsync(1)
    expect(start).toHaveBeenCalledTimes(1)
    const stored = JSON.parse(fs.readFileSync(path.join(cwd, 'schedules.json'), 'utf8'))
    expect(stored.tasks[0]).toMatchObject({ enabled: false, nextRunAt: null, runs: [{ status: 'running' }] })
    restart()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(start).toHaveBeenCalledTimes(1)
    expect(runs(task.id)).toMatchObject([{ status: 'interrupted', reason: 'daemonRestarted' }])
  })

  it('取消的任务不发，超过等待期限记为错过，拒绝过去的时间', async () => {
    const cancelled = save()
    service.request('schedule.setEnabled', { id: cancelled.id, cwd, enabled: false })
    const late = save({ threadId: 'late' })
    service.stop()
    vi.setSystemTime(AT + GRACE)
    restart()
    await vi.advanceTimersByTimeAsync(1)
    expect(start).not.toHaveBeenCalled()
    expect(runs(cancelled.id)).toEqual([])
    expect(runs(late.id)).toMatchObject([{ status: 'missed' }])
    expect(() => save()).toThrow('单次定时任务需要未来的运行时间')
  })

  it('额度拒绝后保存本次结果，重置后也不会再次发送', async () => {
    const task = save()
    start.mockImplementationOnce((execution) => execution.update({ status: 'rateLimited' }, AT + 1000))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(start).toHaveBeenCalledTimes(1)
    expect(tasks()[0]).toMatchObject({ enabled: false, nextRunAt: null })
    expect(runs(task.id)).toMatchObject([{ status: 'rateLimited' }])
  })

  it('其他任务限额且重置时间未知时，已安排的单次发送仍会到点发送', async () => {
    const task = save()
    const daily = save({ threadId: undefined, chatSend: undefined, name: 'Daily',
      cadence: { frequency: 'daily', time: '08:59', timeZone: 'UTC' } })
    service.request('schedule.runNow', { cwd, id: daily.id })
    start.mock.lastCall![0].update({ status: 'rateLimited' })
    expect(tasks().find(({ id }) => id === daily.id)).toMatchObject({ enabled: false, requiresManualResume: true })
    // 标记写入存储，重启后也不能影响单次发送。
    restart()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(start).toHaveBeenCalledTimes(2)
    expect(start.mock.lastCall![0]).toMatchObject({ taskId: task.id, prompt: 'Run the tests' })
    start.mock.lastCall![0].update({ status: 'succeeded', threadId: 'thread' })
    expect(runs(task.id)).toMatchObject([{ status: 'succeeded' }])
    // 周期任务仍须用户手动恢复。
    expect(tasks().find(({ id }) => id === daily.id)).toMatchObject({ enabled: false, requiresManualResume: true })
  })

  it('已知额度在计划时间之后才重置时，不联系 Agent，记为额度不足', async () => {
    const task = save()
    const daily = save({ threadId: undefined, chatSend: undefined, name: 'Daily',
      cadence: { frequency: 'daily', time: '08:59', timeZone: 'UTC' } })
    service.request('schedule.runNow', { cwd, id: daily.id })
    start.mock.lastCall![0].update({ status: 'rateLimited' }, AT + 60 * 60_000)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(start).toHaveBeenCalledTimes(1)
    expect(runs(task.id)).toMatchObject([{ status: 'rateLimited' }])
  })

  it.each(['idle', 'active'])('取消已开始准备的单次发送，晚到的 %s 状态不会发送或重新启用任务', async (status) => {
    service.stop()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const open = vi.fn(async () => { await gate; return { initialize: null, lastSeq: 0 } })
    const send = vi.fn((_client: number, msg: { id: number; method: string }) => {
      if (msg.method === 'thread/read' || msg.method === 'thread/resume') {
        realRunner.receiveResponse('codex', { id: msg.id, result: {
          thread: { id: 'thread', cwd, ephemeral: false, status: { type: status } },
        } })
      }
    })
    const host = { open, handleClientMessage: send, detach: vi.fn() } as unknown as AgentHost
    const realRunner = new ScheduleRunner({ codex: host, claude: host, pi: host })
    service = new ScheduleService(cwd, realRunner, vi.fn(), vi.fn())
    const { id } = save()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(open).toHaveBeenCalledOnce()
    const cancelled = service.request('schedule.setEnabled', { id, cwd, enabled: false })
    expect(cancelled).toMatchObject({ enabled: false, lastRun: { status: 'interrupted' } })
    release()
    await vi.advanceTimersByTimeAsync(1)
    expect(send).not.toHaveBeenCalled()
    expect(realRunner.busy).toBe(false)
    restart()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(start).not.toHaveBeenCalled()
    expect(tasks()[0]).toMatchObject({ enabled: false, nextRunAt: null })
  })
})
