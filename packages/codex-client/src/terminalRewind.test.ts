import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import { closeTerminalRewind, matchesRewindMessage, rewindListPosition, terminalRewindMenu, terminalRewindStep, terminalRewindWalk } from './terminalRewind'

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

it('消息下方的文件改动稍后才补上时，不当成光标移动', () => {
  const bare = list.filter((line) => !line.includes('No code changes'))
  const position = rewindListPosition(list)
  expect(rewindListPosition(bare)).toBe(position)
  const moved = (lines: string[]) => lines.map((line) => line === '    上一个问题' ? '  ❯ 上一个问题' : line === '  ❯ (current)' ? '    (current)' : line)
  expect(rewindListPosition(moved(list))).toBe(rewindListPosition(moved(bare)))
  expect(rewindListPosition(moved(list))).not.toBe(position)
  // 同文的几条连续滚动时，靠未显示的条数区分。
  const scrolled = (count: number) => list.flatMap((line) => line === '    上一个问题' ? [`  ↑ ${count} more`, line] : [line])
  expect(rewindListPosition(scrolled(3))).not.toBe(rewindListPosition(scrolled(2)))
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

type Item = { label: string; detail?: string }
/** 按 2.1.354 的画面绘制消息列表，光标停在 at，等于条数时为 (current)。 */
const menu = (items: Item[], at: number, more = 0) => [border, '  Rewind', '', '  Restore the code and/or conversation to the point before…', '',
  ...(more ? [`    ↑ ${more} more`] : []),
  ...items.flatMap(({ label, detail = 'No code changes' }, index) => [`  ${index === at ? '❯' : ' '} ${label}`, `    ${detail}`, '']),
  `  ${at === items.length ? '❯' : ' '} (current)`, '', '  ↑/↓ to navigate · enter to continue · esc to cancel']
const user = (id: string, text: string, extra = {}) => ({ kind: 'user' as const, id, text, ...extra })
/** 从 (current) 开始按 walk 的指示上移，返回最终结论和停下的位置。 */
function follow(entries: TerminalTranscriptEntry[], labels: string[], id: string, complete = true) {
  const walk = terminalRewindWalk(entries, id, complete)!
  for (let at = labels.length; at >= 0; at--) {
    const screen = terminalRewindMenu(menu(labels.map((label) => ({ label })), at))
    const action = screen?.kind === 'list' ? walk.step(screen) : undefined
    if (action !== 'up') return [action, at]
  }
  return ['top']
}

it('读出光标所在的消息和恢复范围，正文里的光标字符与编号不算', () => {
  const items = [{ label: 'reply only: B' }, { label: '写入 b.txt', detail: 'b.txt +1' }, { label: 'three' }]
  expect(terminalRewindMenu(menu(items, 3, 1))).toEqual({ kind: 'list', above: ['three', '写入 b.txt', 'reply only: B'], more: true })
  expect(terminalRewindMenu(menu(items, 1))).toEqual({ kind: 'list', selected: '写入 b.txt', above: ['reply only: B'], more: false })
  expect(terminalRewindMenu(menu(items, 9))).toBeUndefined()
  expect(terminalRewindMenu(confirm)).toEqual({ kind: 'confirm', message: '上一个问题', option: 'Restore conversation',
    options: ['Restore conversation', 'Summarize from here', 'Never mind'] })
  expect(terminalRewindMenu([border, '  Rewind', '', '  Restore to the point before you sent this message:', '',
    '  │ ❯ 1. Restore conversation', '  │ line two', '  │ (31s ago)', '', '  The conversation goes back to before this message.',
    '  The code will be restored -1 in b.txt.', '', '  ❯ 1. Restore code and conversation', '    2. Restore conversation', '    3. Restore code',
    '    4. Summarize from here', '    5. Summarize up to here', '    6. Never mind', '',
    '  ⚠ Restored files go back whole, losing later changes by anyone.', '', '  enter to confirm · esc to go back'])).toEqual({
    kind: 'confirm', message: '❯ 1. Restore conversation\nline two', option: 'Restore code and conversation',
    options: ['Restore code and conversation', 'Restore conversation', 'Restore code', 'Summarize from here', 'Summarize up to here', 'Never mind'] })
})

it('按会话记录的顺序找到目标，截断、多行、技能、带图和本地命令都能对上', () => {
  const entries = [user('a', '拉取代码 /commit-push all   打包'), { kind: 'interruption' as const, id: 'i' }, user('b', '第一行\n第二行'),
    user('steer', '引导', { steering: 'currentTurn' }), user('c', '/commit-push all'), user('d', '看图', { imageCount: 1 }), user('e', '!ls')]
  const labels = ['拉取代码 /commit-push all   打包', '第一行…', '/commit-push all', '/model opus', '[Image #1] 看图']
  expect(follow(entries, labels, 'd')).toEqual(['open', 4])
  expect(follow(entries, labels, 'c')).toEqual(['open', 2])
  expect(follow(entries, labels, 'a')).toEqual(['open', 0])
  // 中间缺一条普通消息，说明菜单与记录不一致。
  expect(follow(entries, labels.filter((label) => label !== '第一行…'), 'a')).toEqual(['top'])
  expect(terminalRewindWalk(entries, 'steer', true)).toBeUndefined()
})

it('同文消息按条数选中，已退回过或看不全时不误选更早的一条', () => {
  const entries = [user('x', '开始'), user('a', '继续'), user('b', '继续'), user('c', '继续')]
  expect(follow(entries, ['开始', '继续', '继续', '继续'], 'c')).toEqual(['open', 3])
  expect(follow(entries, ['开始', '继续', '继续', '继续'], 'a')).toEqual(['open', 1])
  // c 已被撤回，光标处其实是 b。
  expect(follow(entries, ['开始', '继续', '继续'], 'c')).toEqual([undefined, 2])
  expect(follow(entries.slice(1), ['继续', '继续', '继续'], 'c', false)).toEqual([undefined, 2])
  const walk = terminalRewindWalk(entries, 'c', true)!
  expect(walk.step({ kind: 'list', selected: '继续', above: ['继续', '继续'], more: true })).toBeUndefined()
})

it('对话已退回到目标之前时不再回退，退回更早处后仍可编辑前面的消息', () => {
  const entries = [user('a', '甲'), user('b', '乙'), user('c', '丙')]
  expect(follow(entries, ['甲', '乙'], 'c')).toEqual(['done', 1])
  expect(follow(entries, ['甲', '乙'], 'a')).toEqual(['open', 0])
  expect(follow(entries, ['甲'], 'c')).toEqual(['top'])
})

it('确认页正文须与消息一致，截断时只比省略号之前', () => {
  const entry = user('a', '第一行\n第二行\n第三行')
  expect(matchesRewindMessage('第一行\n第二\n行\n第三行', entry)).toBe(true)
  expect(matchesRewindMessage('第一行\n第二行\n… +1 line', entry)).toBe(true)
  expect(matchesRewindMessage('第一行\n第二行', entry)).toBe(false)
  expect(matchesRewindMessage('…', entry)).toBe(false)
})
