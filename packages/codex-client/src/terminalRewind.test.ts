import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeTerminalRewind, terminalRewindStep } from './terminalRewind'

// 取自 Claude Code 2.1.348 的实际画面，窄屏底栏没有方向键提示。
const border = '▔'.repeat(42)
const rule = '─'.repeat(42)
const list = ['❯ 上一个问题', '  ⎿  完成', border, '  Rewind', '', '  Restore the code and/or conversation', '  to the point before…', '',
  '    上一个问题', '    No code changes', '', '  ❯ (current)', '', '  enter to continue · esc to cancel']
const confirm = [border, '  Rewind', '', '  Restore to the point before you sent this message:', '', '  │ 上一个问题', '',
  '  ❯ 1. Restore conversation', '    2. Summarize from here', '    4. Never mind', '', '  enter to confirm · esc to go back', '']
const idle = ['❯ 上一个问题', rule, '❯ ', rule, '  ⏵⏵ auto mode on']

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

it('只识别末尾完整的原生回退菜单', () => {
  expect(terminalRewindStep(list)).toBe('list')
  expect(terminalRewindStep(confirm)).toBe('confirm')
  expect(terminalRewindStep([...list.slice(0, -1), '  ↑/↓ to navigate · enter to continue · esc to cancel'])).toBe('list')
  for (const lines of [null, idle, list.slice(0, -1), list.slice(3), [...list, ...idle], [border, '  Effort', '  esc to cancel']]) {
    expect(terminalRewindStep(lines)).toBeUndefined()
  }
})

it('从恢复范围逐级退出，每级只按一次 Esc，画面未变时不重复按', async () => {
  let screen: string[] | null = null
  const press = vi.fn()
  const done = closeTerminalRewind(() => screen, press, () => false)
  await vi.advanceTimersByTimeAsync(5000)
  expect(press).not.toHaveBeenCalled()
  screen = confirm
  await vi.advanceTimersByTimeAsync(400)
  expect(press).toHaveBeenCalledTimes(1)
  screen = list
  await vi.advanceTimersByTimeAsync(400)
  expect(press).toHaveBeenCalledTimes(2)
  screen = idle
  await vi.advanceTimersByTimeAsync(100)
  expect(await done).toBe(true)
  expect(press).toHaveBeenCalledTimes(2)
})

it('等待刚写出的命令画出菜单；没有菜单或按键未生效时到期停止；取消后不再按键', async () => {
  let screen = idle
  const press = vi.fn()
  const opening = closeTerminalRewind(() => screen, press, () => false)
  await vi.advanceTimersByTimeAsync(500)
  screen = list
  await vi.advanceTimersByTimeAsync(5000)
  expect(await opening).toBe(true)
  expect(press).toHaveBeenCalledTimes(1)

  press.mockClear()
  screen = idle
  const nothing = closeTerminalRewind(() => screen, press, () => false)
  await vi.advanceTimersByTimeAsync(1200)
  expect(await nothing).toBe(true)

  let cancelled = false
  const stopped = closeTerminalRewind(() => screen, press, () => cancelled)
  cancelled = true
  screen = list
  await vi.advanceTimersByTimeAsync(200)
  expect(await stopped).toBe(false)
  expect(press).not.toHaveBeenCalled()
})
