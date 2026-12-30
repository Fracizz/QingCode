import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SCHEDULE_WARMUP_PROMPT, type ScheduleInput, type ScheduleRun, type ScheduleRuntime, type ScheduleSummary } from '@qn/protocol'
import { RedeemUnconfirmedError, type CreditCheck } from './expiringCredits'
import type { ScheduledExecution } from './runner'
import { ScheduleService } from './service'

const START = '2026-11-27T08:59:45Z'
const DAY = 86_400_000

describe('目标机定时任务', () => {
  let cwd: string
  let service: ScheduleService
  let input: ScheduleInput
  let running: ScheduledExecution | undefined
  const start = vi.fn((task: ScheduledExecution) => { running = task })
  const stop = vi.fn((ids?: ReadonlySet<string>) => {
    if (running && ids?.has(running.taskId)) {
      running.update({ status: 'interrupted' })
      running = undefined
    }
  })
  const runner = { get busy() { return !!running }, start, stop }
  const create = (patch?: Partial<ScheduleInput>) =>
    service.request('schedule.upsert', { ...input, ...patch }) as ScheduleSummary
  const list = () => service.request('schedule.list', { cwd }) as ScheduleSummary[]
  const history = (id: string) => service.request('schedule.runs', { cwd, id }) as ScheduleRun[]

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(START))
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-schedule-'))
    input = {
      cwd, name: 'Daily report', prompt: 'Summarize changes', agent: 'codex', enabled: true,
      cadence: { frequency: 'daily', time: '09:00', timeZone: 'UTC' },
    }
    running = undefined
    start.mockClear()
    stop.mockClear()
    service = new ScheduleService(cwd, runner, vi.fn(), vi.fn())
  })

  afterEach(() => {
    service.stop()
    vi.useRealTimers()
    fs.rmSync(cwd, { recursive: true, force: true })
  })

  it('先持久化记录和下一次触发，忙时跳过重叠任务', async () => {
    const first = create()
    const second = create({ name: 'Second' })
    const at = first.nextRunAt!
    expect(service.keepAlive).toBe(true)

    await vi.advanceTimersByTimeAsync(15_000)
    expect(start).toHaveBeenCalledTimes(1)
    const stored = JSON.parse(fs.readFileSync(path.join(cwd, 'schedules.json'), 'utf8'))
    expect(stored.tasks[0]).toMatchObject({
      nextRunAt: at + DAY, runs: [{ agent: 'codex', status: 'running', scheduledAt: at }],
    })
    expect(history(second.id)).toMatchObject([{ status: 'skipped', reason: 'busy' }])
    expect(() => service.request('schedule.runNow', { cwd, id: second.id })).toThrow()
    running!.update({ threadId: 'thread-one', status: 'waiting' })
    expect(history(first.id)[0]).toMatchObject({ status: 'waiting', threadId: 'thread-one' })
    running!.update({ status: 'succeeded' })
    expect(history(first.id)[0]).toMatchObject({ status: 'succeeded', threadId: 'thread-one' })
  })

  it('重启后收尾未完成的运行，跳过停机期间的触发', async () => {
    const task = create()
    await vi.advanceTimersByTimeAsync(15_000)
    const before = history(task.id)[0]!.id
    service.stop()
    running = undefined
    vi.setSystemTime(new Date('2026-11-28T10:00:00Z'))
    service = new ScheduleService(cwd, runner, vi.fn(), vi.fn())

    expect(start).toHaveBeenCalledTimes(1)
    expect(history(task.id)).toMatchObject([
      { status: 'missed' }, { id: before, status: 'interrupted', reason: 'daemonRestarted' },
    ])
    expect(list()[0]!.nextRunAt).toBe(Date.parse('2026-11-29T09:00:00Z'))
  })

  it('手动和定时运行复用所选对话，旧任务和切回新建的任务仍默认新建', async () => {
    const legacy = create({ enabled: false })
    expect(JSON.parse(fs.readFileSync(path.join(cwd, 'schedules.json'), 'utf8')).version).toBe(1)
    expect(() => create({ threadId: 'wrong id' })).toThrow('请选择此 Agent 的已有对话')
    const task = create({ threadId: 'existing-thread' })
    service.stop()
    service = new ScheduleService(cwd, runner, vi.fn(), vi.fn())

    expect(list().find(({ id }) => id === legacy.id)?.threadId).toBeUndefined()
    expect(list().find(({ id }) => id === task.id)?.threadId).toBe('existing-thread')
    service.request('schedule.runNow', { cwd, id: task.id })
    expect(start.mock.lastCall?.[0].continueThreadId).toBe('existing-thread')
    start.mock.lastCall![0].update({ status: 'succeeded', threadId: 'existing-thread' })
    running = undefined
    await vi.advanceTimersByTimeAsync(15_000)
    expect(start.mock.lastCall?.[0].continueThreadId).toBe('existing-thread')
    start.mock.lastCall![0].update({ status: 'succeeded', threadId: 'existing-thread' })
    running = undefined
    expect(history(task.id).map(({ threadId }) => threadId)).toEqual(['existing-thread', 'existing-thread'])

    const edited = create({ id: task.id, threadId: null })
    expect(edited.threadId).toBeUndefined()
    service.request('schedule.runNow', { cwd, id: task.id })
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ continueThreadId: undefined }))
  })

  it('要求确认 pi 权限，立即运行不改变周期，取消项目信任时中断本项目任务', () => {
    expect(() => create({ agent: 'pi' })).toThrow()
    const task = create({ agent: 'pi', piAcknowledged: true })
    service.request('schedule.runNow', { cwd, id: task.id })
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ agent: 'pi' }))
    expect(list()[0]!.nextRunAt).toBe(task.nextRunAt)
    expect(service.request('schedule.pauseProject', { cwd })).toEqual({ paused: 1 })
    expect(history(task.id)).toMatchObject([{ status: 'interrupted', scheduledAt: null }])
    expect(service.keepAlive).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('移除遗留 Windows 项目不影响 POSIX 任务，创建和运行仍要求本机绝对路径', () => {
    const task = create()
    for (const legacy of ['d:/code/qingcode-next', 'D:\\code\\EcoPaste', '\\\\host\\share\\repo']) {
      expect(service.request('schedule.pauseProject', { cwd: legacy })).toEqual({ paused: 0 })
      expect(() => create({ cwd: legacy })).toThrow('定时任务需要绝对项目路径')
      expect(() => service.request('schedule.runNow', { cwd: legacy, id: task.id })).toThrow('定时任务需要绝对项目路径')
    }
    expect(list()).toEqual([task])
    expect(start).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()
    expect(() => service.request('schedule.pauseProject', { cwd: '\\\\host' })).toThrow('定时任务需要绝对项目路径')
  })

  it.skipIf(process.platform === 'win32')('移除项目时也暂停随旧存储迁入的同路径 Windows 任务', () => {
    const task = create()
    service.stop()
    const file = path.join(cwd, 'schedules.json')
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
    stored.tasks[0].cwd = stored.tasks[0].realCwd = 'D:\\code\\EcoPaste'
    fs.writeFileSync(file, JSON.stringify(stored))
    service = new ScheduleService(cwd, runner, vi.fn(), vi.fn())
    expect(service.request('schedule.pauseProject', { cwd: 'd:/code/ecopaste' })).toEqual({ paused: 1 })
    expect(service.request('schedule.list', {})).toMatchObject([{ id: task.id, enabled: false }])
  })

  it('暂停项目仍拒绝相对路径和无效参数', () => {
    for (const invalid of ['relative', 'D:relative', '', null, 'D:/bad\0path', 'D:/' + 'a'.repeat(4096)]) {
      expect(() => service.request('schedule.pauseProject', { cwd: invalid })).toThrow(/项目路径/)
    }
  })

  it('按任务权限档位启动会话，完全访问需要确认', async () => {
    expect(create().access).toBe('default')
    expect(() => create({ name: 'Full', access: 'fullAccess' } as ScheduleInput)).toThrow()
    const full = create({ name: 'Full', access: 'fullAccess', fullAccessAcknowledged: true } as ScheduleInput)
    expect(full.access).toBe('fullAccess')
    // Claude 没有显式档位时沿用计划模式。
    expect(create({ name: 'Claude', agent: 'claude' }).access).toBe('plan')
    // 不支持的档位回落到默认，不会悄悄提权。
    expect(create({ name: 'Bad', access: 'nope' } as unknown as ScheduleInput).access).toBe('default')

    service.request('schedule.runNow', { cwd, id: full.id })
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ access: 'fullAccess' }))
    // 运行记录带上实际档位，打开对话时据此显示权限。
    expect(history(full.id)[0]).toMatchObject({ status: 'running', access: 'fullAccess' })
  })

  it('保存模型与推理强度，没选模型时强度也跟随 Agent 配置', () => {
    const picked = create({ model: 'gpt-5-codex', effort: 'high' } as ScheduleInput)
    expect(picked).toMatchObject({ model: 'gpt-5-codex', effort: 'high' })
    expect(create({ name: 'Inherit', effort: 'high' } as ScheduleInput)).toMatchObject({ model: null, effort: null })
    expect(create({ name: 'Blank', model: '  ' } as ScheduleInput).model).toBeNull()

    service.request('schedule.runNow', { cwd, id: picked.id })
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'gpt-5-codex', effort: 'high' }))
  })

  it('省略项目路径时列出目标上全部项目的任务', () => {
    const other = fs.mkdtempSync(path.join(cwd, 'other-'))
    const own = create()
    const foreign = create({ cwd: other, name: 'Other project' })
    expect(list().map(({ id }) => id)).toEqual([own.id])
    expect((service.request('schedule.list', {}) as ScheduleSummary[]).map(({ id }) => id)).toEqual([own.id, foreign.id])
    expect(service.request('schedule.capabilities', {}))
      .toEqual({ continueThread: true, listAll: true, skills: true, warmup: true, warmupInterval: true, resetCredit: true,
        once: true, limitContinuation: true })
  })

  it('重启后保留提示词引用的技能，编辑删除标记后清除引用', () => {
    const skill = { name: 'review', path: '/skills/review/SKILL.md' }
    const task = create({ prompt: '$review 检查进展 $PATH', skills: [skill, skill] })
    service.stop()
    service = new ScheduleService(cwd, runner, vi.fn(), vi.fn())
    expect(list()[0]).toMatchObject({ id: task.id, prompt: '/review 检查进展 $PATH', skills: [skill] })
    create({ id: task.id, prompt: '检查进展' })
    expect(list()[0]?.skills).toBeUndefined()
  })

  it('限额暂停同一 Agent 的任务，保留其他 Agent 的计划', () => {
    const task = create()
    const codex = create({ name: 'Another Codex task' })
    const claude = create({ agent: 'claude' })
    service.request('schedule.runNow', { cwd, id: task.id })
    const resetAt = Date.parse('2026-11-27T12:00:00Z')
    running!.update({ status: 'rateLimited' }, resetAt)
    expect(list().find(({ id }) => id === codex.id)).toMatchObject({
      rateLimitedUntil: resetAt, nextRunAt: Date.parse('2026-11-28T09:00:00Z'),
    })
    expect(list().find(({ id }) => id === claude.id)?.nextRunAt).toBe(claude.nextRunAt)
  })
  it('缺少重置时间时停用计划，明确重新启用前拒绝立即运行', () => {
    const first = create()
    const second = create({ name: 'Second' })
    service.request('schedule.runNow', { cwd, id: first.id })
    running!.update({ status: 'rateLimited' })
    running = undefined
    expect(list()).toMatchObject([
      { enabled: false, requiresManualResume: true }, { enabled: false, requiresManualResume: true },
    ])
    expect(() => service.request('schedule.runNow', { cwd, id: second.id })).toThrow('额度尚未恢复')
    service.request('schedule.setEnabled', { cwd, id: first.id, enabled: true })
    expect(list()).toMatchObject([
      { enabled: true, requiresManualResume: false }, { enabled: false, requiresManualResume: false },
    ])
  })


  it('预热任务固定提示词和默认档位，不继续已有对话', () => {
    const task = create({ kind: 'warmup', prompt: '随便写的提示词', threadId: 'thread-1', access: 'fullAccess', model: 'gpt-5' })
    expect(task).toMatchObject({ kind: 'warmup', prompt: SCHEDULE_WARMUP_PROMPT, access: 'default', model: null })
    expect(task.threadId).toBeUndefined()
    // pi 没有官方额度接口，预热退回提示词任务。
    expect(create({ name: 'pi 预热', kind: 'warmup', agent: 'pi', piAcknowledged: true, prompt: 'hi' }))
      .toMatchObject({ kind: 'prompt', prompt: 'hi' })
  })

  describe('按间隔预热', () => {
    const at = (time: string) => Date.parse(`2026-11-27T${time}Z`)
    const interval = { frequency: 'daily', time: '09:00', timeZone: 'UTC', intervalHours: 5 } as const
    const warm = (resetsAt: number | null) => {
      running!.update({ status: 'succeeded', kind: 'warmup', warmup: {
        primary: resetsAt === null ? null : { usedPercent: 1, resetsAt: resetsAt / 1000, windowDurationMins: 300 }, secondary: null,
      } })
      running = undefined
    }
    const setup = (now: string) => {
      vi.setSystemTime(at(now))
      const task = create({ kind: 'warmup', cadence: interval })
      service.request('schedule.runNow', { cwd, id: task.id })
      return task.id
    }

    it('下一次顺延到窗口重置之后，读不到窗口时按计划时刻', () => {
      const id = setup('09:00:01')
      expect(list()[0]!.nextRunAt).toBe(at('14:00:00'))
      warm(at('14:00:05'))
      expect(list()[0]!.nextRunAt).toBe(at('14:01:05'))
      // 暂停后重新启用，仍按已知的窗口重置时间排。
      service.request('schedule.setEnabled', { cwd, id, enabled: false })
      service.request('schedule.setEnabled', { cwd, id, enabled: true })
      expect(list()[0]!.nextRunAt).toBe(at('14:01:05'))

      vi.setSystemTime(at('14:01:06'))
      service.request('schedule.runNow', { cwd, id })
      warm(null)
      expect(list()[0]!.nextRunAt).toBe(at('19:00:00'))
    })

    it('窗口远未结束的时刻跳过，落在旧窗口末尾时重置后补一次', () => {
      setup('13:30:00')
      warm(at('18:30:00'))
      expect(list()[0]!.nextRunAt).toBe(at('19:00:00'))
      const other = setup('14:00:00')
      warm(at('14:05:00'))
      expect(list().find(({ id }) => id === other)!.nextRunAt).toBe(at('14:06:00'))
    })

    it('提示词任务不保留间隔', () => {
      expect(create({ cadence: interval }).cadence).not.toHaveProperty('intervalHours', 5)
      expect(create({ kind: 'warmup', cadence: interval }).cadence).toHaveProperty('intervalHours', 5)
    })
  })

  describe('使用重置卡任务', () => {
    const HOUR = 3600_000
    const check = vi.fn<(runtime: ScheduleRuntime) => Promise<CreditCheck>>()
    const card = (patch?: Partial<ScheduleInput>) => create({
      kind: 'resetCredit', cadence: undefined, prompt: '', resetCreditAcknowledged: true, ...patch,
    })
    const restart = () => {
      service.stop()
      service = new ScheduleService(cwd, runner, vi.fn(), vi.fn(), { check })
    }

    beforeEach(() => {
      check.mockReset()
      restart()
    })

    it('不需要定时规则，只有 Codex 支持，每次保存都要确认，不能立即运行', () => {
      expect(() => card({ resetCreditAcknowledged: undefined })).toThrow('请确认在重置卡过期前自动使用')
      expect(() => card({ agent: 'claude' })).toThrow('请填写有效的任务名称')
      expect(() => create({ cadence: undefined })).toThrow('请填写有效的任务名称')
      const task = card({ cadence: input.cadence })
      expect(task).toMatchObject({ kind: 'resetCredit', prompt: '', enabled: true, nextRunAt: null })
      expect(task.cadence).toBeUndefined()
      expect(() => service.request('schedule.runNow', { cwd, id: task.id })).toThrow('使用重置卡的任务不能立即运行')
      expect(service.keepAlive).toBe(true)
      restart()
      expect(list()).toMatchObject([{ id: task.id, kind: 'resetCredit', enabled: true, nextRunAt: null }])
    })

    it('启用后读取过期时间，过期前一分钟处理，有任务在运行也不耽误', async () => {
      const expiresAt = Date.now() + 3 * HOUR
      check.mockResolvedValueOnce({ nextExpiresAt: expiresAt })
      const task = card()
      await vi.advanceTimersByTimeAsync(10)
      expect(check).toHaveBeenCalledTimes(1)
      expect(list()[0]!.resetCreditExpiresAt).toBe(expiresAt)
      const other = create({ name: 'Other', cadence: { ...input.cadence!, time: '23:00' } })
      service.request('schedule.runNow', { cwd, id: other.id })

      await vi.advanceTimersByTimeAsync(expiresAt - 60_000 - Date.now() - 1)
      expect(check).toHaveBeenCalledTimes(1)
      check.mockResolvedValueOnce({ outcome: 'reset', nextExpiresAt: null })
      await vi.advanceTimersByTimeAsync(2)
      expect(check).toHaveBeenCalledTimes(2)
      expect(history(task.id)).toMatchObject([{ status: 'succeeded', reason: 'resetCreditRedeemed', kind: 'resetCredit' }])
      expect(list().find(({ id }) => id === task.id)!.resetCreditExpiresAt).toBeNull()
    })

    it('没有临近过期的卡时每天核对一次，暂停后不再核对', async () => {
      check.mockResolvedValue({ nextExpiresAt: null })
      const task = card()
      await vi.advanceTimersByTimeAsync(10)
      await vi.advanceTimersByTimeAsync(DAY)
      expect(check).toHaveBeenCalledTimes(2)
      expect(history(task.id)).toEqual([])
      service.request('schedule.setEnabled', { cwd, id: task.id, enabled: false })
      await vi.advanceTimersByTimeAsync(2 * DAY)
      expect(check).toHaveBeenCalledTimes(2)
    })

    it('客户端读到的重置卡与记录不一致时立即重新核对', async () => {
      const limits = (expiresAt?: number) => ({ rateLimitResetCredits: {
        availableCount: expiresAt ? 1 : 0,
        credits: expiresAt ? [{ id: 'a', resetType: 'codexRateLimits', status: 'available', expiresAt: expiresAt / 1000 }] : [],
      } })
      const expiresAt = (Math.floor(Date.now() / 1000) + 9 * 86_400) * 1000
      check.mockResolvedValueOnce({ nextExpiresAt: null })
      card()
      await vi.advanceTimersByTimeAsync(10)
      expect(list()[0]!.resetCreditExpiresAt).toBeNull()

      check.mockResolvedValueOnce({ nextExpiresAt: expiresAt })
      service.observeCredits(limits(expiresAt))
      await vi.advanceTimersByTimeAsync(10)
      expect(list()[0]!.resetCreditExpiresAt).toBe(expiresAt)
      // 一致、缺少明细或即将过期时都不重新核对。
      service.observeCredits(limits(expiresAt))
      service.observeCredits({ rateLimitResetCredits: { availableCount: 1, credits: null } })
      service.observeCredits(limits(Date.now() + 30_000))
      await vi.advanceTimersByTimeAsync(10)
      expect(check).toHaveBeenCalledTimes(2)

      check.mockResolvedValueOnce({ nextExpiresAt: null })
      service.observeCredits(limits())
      await vi.advanceTimersByTimeAsync(10)
      expect(list()[0]!.resetCreditExpiresAt).toBeNull()
    })

    it('没有读到卡片明细时一小时后重试', async () => {
      check.mockResolvedValue({})
      card()
      await vi.advanceTimersByTimeAsync(10)
      expect(list()[0]).not.toHaveProperty('resetCreditExpiresAt')
      await vi.advanceTimersByTimeAsync(HOUR)
      expect(check).toHaveBeenCalledTimes(2)
    })

    it('额度耗尽且缺少重置时间时仍保持启用，重新启用它不解除其他任务的暂停', async () => {
      check.mockResolvedValue({ nextExpiresAt: null })
      const credit = card()
      const task = create()
      service.request('schedule.runNow', { cwd, id: task.id })
      running!.update({ status: 'rateLimited' })
      running = undefined
      const state = () => [credit.id, task.id].map((id) => list().find((item) => item.id === id))
      const expected = [{ enabled: true, requiresManualResume: false }, { enabled: false, requiresManualResume: true }]
      expect(state()).toMatchObject(expected)
      service.request('schedule.setEnabled', { cwd, id: credit.id, enabled: true })
      expect(state()).toMatchObject(expected)
    })

    it('临近过期时短间隔重试，到期仍未确认则记为失败', async () => {
      const expiresAt = Date.now() + 40_000
      check.mockRejectedValue(new RedeemUnconfirmedError(expiresAt))
      const task = card()
      await vi.advanceTimersByTimeAsync(40_000)
      expect(check.mock.calls.length).toBeGreaterThan(3)
      expect(history(task.id)).toMatchObject([{ status: 'failed', reason: 'resetCreditUnconfirmed' }])
      const calls = check.mock.calls.length
      await vi.advanceTimersByTimeAsync(60_000)
      expect(check).toHaveBeenCalledTimes(calls)
    })

    it('用卡后解除限额暂停，任务回到原计划', async () => {
      check.mockResolvedValueOnce({ nextExpiresAt: Date.now() + HOUR })
      const credit = card()
      const task = create()
      await vi.advanceTimersByTimeAsync(10)
      service.request('schedule.runNow', { cwd, id: task.id })
      running!.update({ status: 'rateLimited' }, Date.now() + 3 * DAY)
      running = undefined
      check.mockResolvedValueOnce({ outcome: 'reset', nextExpiresAt: null })
      await vi.advanceTimersByTimeAsync(HOUR)
      expect(history(credit.id)[0]).toMatchObject({ reason: 'resetCreditRedeemed' })
      expect(list().find(({ id }) => id === task.id)).toMatchObject({
        rateLimitedUntil: null, nextRunAt: Date.parse('2026-11-28T09:00:00Z'),
      })
    })

    it('停机期间过期的卡记为错过', async () => {
      check.mockResolvedValue({ nextExpiresAt: Date.now() + HOUR })
      const task = card()
      await vi.advanceTimersByTimeAsync(10)
      service.stop()
      vi.setSystemTime(Date.now() + 2 * HOUR)
      check.mockResolvedValue({ nextExpiresAt: null })
      restart()
      await vi.advanceTimersByTimeAsync(10)
      expect(history(task.id)).toMatchObject([{ status: 'missed', reason: 'resetCreditMissed' }])
    })

    it('旧版预热任务里的过期前自动使用拆成独立任务，额度耗尽时自动使用的授权清除', () => {
      const old = create({ kind: 'warmup', name: '预热' })
      service.stop()
      const file = path.join(cwd, 'schedules.json')
      const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
      const expiresAt = Date.now() + HOUR
      const run = { agent: 'codex', kind: 'warmup', status: 'succeeded', scheduledAt: null, startedAt: null, finishedAt: 1 }
      Object.assign(stored.tasks[0], {
        autoRedeemResetCredit: true, redeemExpiringResetCredit: true, creditCheckAt: expiresAt - 60_000, creditExpiresAt: expiresAt,
        runs: [{ ...run, id: 'used', reason: 'resetCreditRedeemed' }, { ...run, id: 'warm' }],
      })
      fs.writeFileSync(file, JSON.stringify(stored))
      restart()
      const [warm, credit] = list()
      expect(list()).toHaveLength(2)
      expect(warm).toMatchObject({ id: old.id, kind: 'warmup', cadence: input.cadence, nextRunAt: old.nextRunAt })
      expect(credit).toMatchObject({ kind: 'resetCredit', name: '预热', enabled: true, resetCreditExpiresAt: expiresAt })
      expect(history(old.id).map(({ id }) => id)).toEqual(['warm'])
      expect(history(credit!.id)).toMatchObject([{ id: 'used', kind: 'resetCredit' }])
      const saved = fs.readFileSync(file, 'utf8')
      expect(saved).not.toMatch(/autoRedeemResetCredit|redeemExpiringResetCredit/)
      // 再次重启不会重复拆分。
      restart()
      expect(list()).toHaveLength(2)
    })
  })

  it('旧存储没有任务类型时按提示词任务恢复', () => {
    const task = create()
    service.stop()
    const file = path.join(cwd, 'schedules.json')
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
    delete stored.tasks[0].kind
    fs.writeFileSync(file, JSON.stringify(stored))
    service = new ScheduleService(cwd, runner, vi.fn(), vi.fn())
    expect(list()).toMatchObject([{ id: task.id, kind: 'prompt' }])
  })
})
