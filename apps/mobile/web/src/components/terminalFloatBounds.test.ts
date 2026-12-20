import { expect, it } from 'vitest'
import { clampFloat, floatBounds, snapFloat } from './terminalFloatBounds'

const size = { width: 360, height: 800, contentTop: 0 }

it('只能在右上区域移动，终端视图避开右侧滚动条', () => {
  const chat = floatBounds({ ...size, terminal: false })
  expect(clampFloat({ top: 0, right: -20 }, chat)).toEqual({ top: 60, right: 0 })
  expect(clampFloat({ top: 900, right: 900 }, chat)).toEqual({ top: 276, right: 136 })
  expect(clampFloat({ top: 100, right: 0 }, floatBounds({ ...size, terminal: true }))).toEqual({ top: 100, right: 28 })
})

it('顶部有提示条或键盘压缩高度时仍在内容区上沿以下', () => {
  expect(clampFloat({ top: 60, right: 0 }, floatBounds({ ...size, contentTop: 120, terminal: false })).top).toBe(128)
  expect(clampFloat({ top: 200, right: 0 }, floatBounds({ ...size, height: 120, terminal: false })).top).toBe(60)
})

it('靠近右边缘时吸附，离得远则保留落点', () => {
  const terminal = floatBounds({ ...size, terminal: true })
  expect(snapFloat({ top: 100, right: 40 }, terminal)).toEqual({ top: 100, right: 0 })
  expect(snapFloat({ top: 100, right: 80 }, terminal)).toEqual({ top: 100, right: 80 })
})
