// @vitest-environment jsdom
import { Terminal } from '@xterm/xterm'
import { expect, it, vi } from 'vitest'
import { attachTerminalTouchScroll, programJumpKeys, programScrollMode, programScrollRate, type ProgramScrollMode } from './terminalScrollInput'

it('备用屏支持翻页，并在程序开启鼠标滚轮后改为滚轮', async () => {
  const terminal = new Terminal()
  const write = (data: string) => new Promise<void>((resolve) => terminal.write(data, resolve))
  try {
    expect(programScrollMode(terminal, true)).toBeNull()
    await write('\x1b[?1049h\x1b[?9h')
    expect(programScrollMode(terminal, true)).toBe('page')
    await write('\x1b[?1000h\x1b[?1006h')
    expect(programScrollMode(terminal, true)).toBe('wheel')
    expect(programScrollMode(terminal, false)).toBeNull()
    await write('\x1b[?1000l\x1b[?1049l')
    expect(programScrollMode(terminal, true)).toBeNull()
  } finally {
    terminal.dispose()
  }
})

it('竖向触摸累计细小位移，换方向可上滚，横向和多指手势不发送滚动', () => {
  const screen = document.createElement('div')
  vi.spyOn(screen, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400))
  const scroll = vi.fn()
  let mode: ProgramScrollMode | 'local' = 'wheel'
  const dispose = attachTerminalTouchScroll(screen, () => mode, scroll, () => 20)
  const touch = (type: string, x: number, y: number, two = false) => {
    const event = new Event(type, { cancelable: true })
    const point = { clientX: x, clientY: y, identifier: 1 }
    Object.defineProperty(event, 'touches', { value: two ? [point, { ...point, identifier: 2 }] : [point] })
    screen.dispatchEvent(event)
    return event.defaultPrevented
  }
  touch('touchstart', 60, 130)
  expect(touch('touchmove', 60, 125)).toBe(false)
  expect(touch('touchmove', 60, 119)).toBe(true)
  expect(scroll).not.toHaveBeenCalled()
  touch('touchmove', 60, 109)
  touch('touchmove', 60, 132)
  expect(scroll.mock.calls).toEqual([['wheel', 1, 60, 109], ['wheel', -1, 60, 132]])

  touch('touchstart', 60, 130)
  expect(touch('touchmove', 110, 120)).toBe(false)
  touch('touchmove', 60, 100)
  touch('touchstart', 60, 130)
  expect(touch('touchmove', 60, 90, true)).toBe(false)
  expect(scroll).toHaveBeenCalledTimes(2)

  mode = 'page'
  touch('touchstart', 60, 160)
  touch('touchmove', 60, 90)
  expect(scroll).toHaveBeenCalledTimes(2)
  touch('touchmove', 60, 50)
  expect(scroll).toHaveBeenLastCalledWith('page', 1, 60, 50)
  dispose()
  touch('touchmove', 60, 190)
  expect(scroll).toHaveBeenCalledTimes(3)
})

it('只有 Claude 全屏滚轮模式使用 Ctrl+Home 和 Ctrl+End 跳转', () => {
  expect(programJumpKeys('claude', 'wheel', true)).toEqual({ top: '\x1b[1;5H', bottom: '\x1b[1;5F' })
  expect(programJumpKeys('claude', 'wheel', false)).toBeNull()
  expect(programJumpKeys('claude', 'page', true)).toBeNull()
  expect(programJumpKeys('claude', null, true)).toBeNull()
  for (const agent of ['codex', 'pi', undefined] as const) expect(programJumpKeys(agent, 'wheel', true)).toBeNull()
})

it('变速胶囊向两侧加速，中心附近停止', () => {
  expect(programScrollRate(0.05)).toBe(0)
  expect(programScrollRate(-1)).toBe(-36)
  expect(programScrollRate(1)).toBe(36)
  expect(programScrollRate(0.5)).toBeLessThan(programScrollRate(0.8))
})
