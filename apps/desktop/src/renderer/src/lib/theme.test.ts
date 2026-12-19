// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const setTheme = vi.fn()

beforeEach(() => {
  vi.resetModules()
  setTheme.mockReset()
  vi.stubGlobal('qn', { setTheme })
})
afterEach(() => { vi.unstubAllGlobals() })

it('遮罩打开、叠加、切换主题和关闭时同步系统窗口按钮', async () => {
  const { applyTheme, pushWindowScrim } = await import('./theme')
  applyTheme('light')
  expect(setTheme).toHaveBeenLastCalledWith('light', 0)

  const closeFirst = pushWindowScrim(0.6)
  expect(setTheme).toHaveBeenLastCalledWith('light', 0.6)
  const closeSecond = pushWindowScrim(0.5)
  expect(setTheme.mock.lastCall![1]).toBeCloseTo(0.8)

  closeFirst()
  expect(setTheme.mock.lastCall![1]).toBeCloseTo(0.5)
  applyTheme('gray')
  expect(setTheme).toHaveBeenLastCalledWith('gray', 0.5)

  closeSecond()
  closeSecond()
  expect(setTheme).toHaveBeenLastCalledWith('gray', 0)
})
