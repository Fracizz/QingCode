// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  checkForAppUpdates, readUpdateChecks, saveUpdateCheck, scheduleUpdateChecks, updateStatusText,
} from './automaticUpdates'

const day = 86_400_000
const interval = day / 4
const retry = 15 * 60_000
const check = vi.fn<Parameters<typeof scheduleUpdateChecks>[1]>()
const events = new EventTarget()
const triggers = () => check.mock.calls.map(([trigger]) => trigger)
let stop: () => void

async function start() {
  stop = scheduleUpdateChecks(events, check)
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  sessionStorage.clear()
  check.mockReset().mockResolvedValue(null)
})

afterEach(() => {
  stop()
  vi.useRealTimers()
})

it('默认冷启动和每 6 小时检查，重载与恢复不重复触发，错过多轮只补一次', async () => {
  expect(readUpdateChecks()).toEqual({ startup: true, periodic: true, intervalDays: 0.25 })
  await start()
  expect(triggers()).toEqual(['startup'])
  await vi.advanceTimersByTimeAsync(interval - 1)
  stop()
  await start()
  expect(check).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1)
  vi.setSystemTime(Date.now() + 3 * day)
  events.dispatchEvent(new Event('qn-resume'))
  events.dispatchEvent(new Event('focus'))
  expect(triggers()).toEqual(['startup', 'periodic', 'periodic'])
})

it('每次冷启动都检查，与到期的定时检查合并，关闭定期后仍可启动检查', async () => {
  await start()
  for (const delay of [1000, day]) {
    stop()
    vi.setSystemTime(Date.now() + delay)
    sessionStorage.clear()
    await start()
  }
  saveUpdateCheck('periodic', false)
  expect(updateStatusText()).toContain('下次启动时检查')
  await vi.advanceTimersByTimeAsync(day)
  stop()
  sessionStorage.clear()
  await start()
  expect(triggers()).toEqual(['startup', 'startup', 'startup', 'startup'])
})

it('只开定时检查时跨冷启动计时，关闭立即取消，重新启用重新计时', async () => {
  saveUpdateCheck('startup', false)
  await start()
  await vi.advanceTimersByTimeAsync(interval / 2)
  stop()
  sessionStorage.clear()
  await start()
  expect(check).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(interval / 2)
  expect(triggers()).toEqual(['periodic'])
  saveUpdateCheck('periodic', false)
  expect(updateStatusText()).toContain('自动检查已关闭')
  await vi.advanceTimersByTimeAsync(2 * day)
  saveUpdateCheck('periodic', true)
  await vi.advanceTimersByTimeAsync(interval - 1)
  expect(check).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1)
  expect(check).toHaveBeenCalledTimes(2)
})

it.each([1, 3, 7] as const)('保留旧版明确选择的 %i 天间隔，手动检查不改变正常周期', async (days) => {
  localStorage.setItem('qn.updates.intervalDays', String(days))
  await start()
  await vi.advanceTimersByTimeAsync(days * day - 1)
  check.mockResolvedValueOnce({ version: '1.2.3' })
  checkForAppUpdates()
  await vi.advanceTimersByTimeAsync(0)
  expect(updateStatusText()).toContain('1.2.3 可更新')
  await vi.advanceTimersByTimeAsync(1)
  expect(triggers()).toEqual(['startup', 'manual', 'periodic'])
})

it('更改频率从上次自动检查重新计算', async () => {
  await start()
  saveUpdateCheck('intervalDays', 7)
  await vi.advanceTimersByTimeAsync(3 * day)
  expect(check).toHaveBeenCalledOnce()
  saveUpdateCheck('intervalDays', 3)
  expect(triggers()).toEqual(['startup', 'periodic'])
})

it('旧版计时可以迁移，但未保存结果时不显示成功', async () => {
  localStorage.setItem('qn.nextUpdateCheck', String(Date.now() + day - interval + 5000))
  localStorage.setItem('qn.updates.intervalDays', '0')
  saveUpdateCheck('startup', false)
  await start()
  expect(readUpdateChecks().intervalDays).toBe(0.25)
  expect(updateStatusText()).toContain('结果未知')
  await vi.advanceTimersByTimeAsync(4999)
  expect(check).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(updateStatusText()).toContain('当前已是最新版本')
})

it('启动和定时每轮失败 15 分钟后仅重试一次，重载和恢复不能追加重试', async () => {
  check.mockRejectedValue(new Error('offline'))
  await start()
  expect(updateStatusText()).toContain('检查失败')
  expect(updateStatusText()).toContain('下次重试')
  await vi.advanceTimersByTimeAsync(retry - 1)
  stop()
  await start()
  expect(check).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1)
  expect(updateStatusText()).toContain('重试失败')
  expect(updateStatusText()).toContain('下次定期检查')
  stop()
  await start()
  events.dispatchEvent(new Event('qn-resume'))
  await vi.advanceTimersByTimeAsync(interval - 1)
  expect(triggers()).toEqual(['startup', 'startup'])
  await vi.advanceTimersByTimeAsync(1 + 2 * retry)
  expect(triggers()).toEqual(['startup', 'startup', 'periodic', 'periodic'])
})

it('只开启动检查也只重试一次，关闭启动后取消待重试', async () => {
  check.mockRejectedValue(new Error('offline'))
  saveUpdateCheck('periodic', false)
  await start()
  await vi.advanceTimersByTimeAsync(day)
  expect(check).toHaveBeenCalledTimes(2)
  expect(updateStatusText()).toContain('下次启动时检查')
  stop()
  sessionStorage.clear()
  await start()
  saveUpdateCheck('startup', false)
  await vi.advanceTimersByTimeAsync(day)
  expect(check).toHaveBeenCalledTimes(3)
})

it('手动成功取消待重试，手动失败不安排重试', async () => {
  check.mockRejectedValueOnce(new Error('offline'))
  await start()
  checkForAppUpdates()
  await vi.advanceTimersByTimeAsync(retry)
  expect(updateStatusText()).not.toContain('下次重试')
  check.mockRejectedValueOnce(new Error('offline'))
  checkForAppUpdates()
  await vi.advanceTimersByTimeAsync(retry)
  expect(triggers()).toEqual(['startup', 'manual', 'manual'])
  expect(updateStatusText()).toContain('检查失败')
})

it('重试进行中重复唤醒不并发，手动检查接替后忽略迟到的失败', async () => {
  let reject!: (error: Error) => void
  const pending = new Promise<null>((_, fail) => { reject = fail })
  check.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(pending)
  await start()
  await vi.advanceTimersByTimeAsync(retry)
  events.dispatchEvent(new Event('focus'))
  events.dispatchEvent(new Event('qn-resume'))
  expect(updateStatusText()).toContain('正在检查更新')
  checkForAppUpdates()
  reject(new Error('offline'))
  await vi.advanceTimersByTimeAsync(retry)
  expect(triggers()).toEqual(['startup', 'startup', 'manual'])
  expect(updateStatusText()).toContain('当前已是最新版本')
})
