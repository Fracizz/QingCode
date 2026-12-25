import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { noteDeviceSend, watchDeviceActivity } from './deviceActivity'

function page() {
  const listeners = new Set<() => void>()
  return {
    hidden: false,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    hide(value: boolean) {
      this.hidden = value
      for (const listener of listeners) listener()
    },
  }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => vi.useRealTimers())

it.each(['codex', 'claude', 'pi'])('兼容旧服务，按 %s 的活动轮次判断，常驻空闲进程不算回复', async (kind) => {
  let active = true
  const update = vi.fn()
  const stop = watchDeviceActivity(kind, async ({ agent }) => ({
    running: true, activeTurns: active && agent === kind ? 1 : 0,
  }), page(), update)
  await vi.advanceTimersByTimeAsync(0)
  expect(update).toHaveBeenLastCalledWith('reply')
  active = false
  await vi.advanceTimersByTimeAsync(2000)
  expect(update).toHaveBeenLastCalledWith('idle')
  stop()
})

it('只记录发出的消息、引导和终端聊天提交，同设备的连续发送重新计时', async () => {
  const update = vi.fn()
  const stop = watchDeviceActivity('pc', async () => ({ chatActive: true }), page(), update)
  await vi.advanceTimersByTimeAsync(0)
  noteDeviceSend('codex.send', { targetId: 'pc', msg: { method: 'thread/list' } })
  noteDeviceSend('mobile.term.chatInput', { action: 'paste' }, 'pc')
  expect(update).toHaveBeenLastCalledWith('reply')
  noteDeviceSend('codex.send', { targetId: 'pc', msg: { method: 'turn/steer' } })
  expect(update).toHaveBeenLastCalledWith('send')
  await vi.advanceTimersByTimeAsync(2000)
  noteDeviceSend('server.req', { targetId: 'pc', method: 'term.chatInput', params: { action: 'submit' } })
  await vi.advanceTimersByTimeAsync(2000)
  expect(update).toHaveBeenLastCalledWith('send')
  await vi.advanceTimersByTimeAsync(500)
  expect(update).toHaveBeenLastCalledWith('reply')
  stop()
})

it('不可见时暂停读取，查询失败回到空闲，离开页面后不再读取或提交迟到结果', async () => {
  const view = page()
  const update = vi.fn()
  let resolve!: (result: unknown) => void
  const slow = new Promise<unknown>((done) => { resolve = done })
  const read = vi.fn().mockResolvedValueOnce({ chatActive: true }).mockRejectedValueOnce(new Error('offline')).mockReturnValue(slow)
  const stop = watchDeviceActivity('device', read, view, update)
  await vi.advanceTimersByTimeAsync(0)
  expect(update).toHaveBeenLastCalledWith('reply')
  view.hide(true)
  await vi.advanceTimersByTimeAsync(20000)
  expect(read).toHaveBeenCalledTimes(1)
  view.hide(false)
  await vi.advanceTimersByTimeAsync(0)
  expect(update).toHaveBeenLastCalledWith('idle')
  await vi.advanceTimersByTimeAsync(20000)
  expect(read).toHaveBeenCalledTimes(3)
  stop()
  resolve({ chatActive: true })
  view.hide(false)
  await vi.advanceTimersByTimeAsync(10000)
  expect(update).toHaveBeenLastCalledWith('idle')
  expect(read).toHaveBeenCalledTimes(3)
})
