// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

const key = 'qn-chat-reading-positions'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  localStorage.removeItem(key)
  vi.resetModules()
})

it('连续滚动合并写入，重启后只读最近 50 个会话的锚点', async () => {
  vi.useFakeTimers()
  const write = vi.spyOn(Storage.prototype, 'setItem')
  const positions = await import('./chatReadingPositions')
  for (let i = 0; i < 51; i++) {
    positions.rememberReadingPosition(String(i), { key: 'reply', offset: -i })
    vi.advanceTimersByTime(10)
  }
  expect(write).not.toHaveBeenCalled()
  vi.advanceTimersByTime(250)
  expect(write).toHaveBeenCalledOnce()
  vi.resetModules()
  const restarted = await import('./chatReadingPositions')
  expect(restarted.hasReadingPosition('0')).toBe(false)
  expect(restarted.readingPosition('1')).toEqual({ key: 'reply', offset: -1 })
  expect(restarted.readingPosition('50')).toEqual({ key: 'reply', offset: -50 })
})

it('忽略无效锚点，存储不可用时仍可在当前窗口切回', async () => {
  localStorage.setItem(key, JSON.stringify([null, ['broken', 'x', 'bad'], ['ok', 'item', -5]]))
  const positions = await import('./chatReadingPositions')
  expect(positions.hasReadingPosition('broken')).toBe(false)
  expect(positions.hasReadingPosition('ok')).toBe(true)
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full') })
  positions.rememberReadingPosition('another', { key: 'item', offset: 4 })
  positions.flushReadingPositions()
  expect(positions.readingPosition('another')).toEqual({ key: 'item', offset: 4 })
})
