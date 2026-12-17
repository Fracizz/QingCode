import type { TermAgentStatus, TerminalChatInputParams } from '@qn/protocol'
import { expect, it } from 'vitest'
import { ClaudeDecision } from './claudeDecision'

const working: TermAgentStatus = { state: 'working', source: 'hook' }
const question: TermAgentStatus = { state: 'blocked', kind: 'question', source: 'hook' }
function respond(text: string, decisionSeq: number, sendId = 'a'): TerminalChatInputParams {
  return { action: 'respond', text, decisionSeq, sendId, termId: 'term', sessionId: 'session', revision: 'rev' }
}

it('模式提示、移动二选一光标和确认分别消费用户手势，未重画时不能继续', () => {
  const menu = new ClaudeDecision()
  menu.hook({ name: 'PreToolUse', toolName: 'Write' })
  menu.observe("Auto mode can't check actions in this session\renter to stay in auto mode · shift+tab to leave for accept edits mode and stop")
  expect(menu.current(working, 1)).toBeUndefined()
  menu.observe(' · esc to cancel')
  const mode = menu.current(working, 2)!
  expect(mode.kind).toBe('mode')
  expect(menu.consume(respond('1', 2), mode)).toBeUndefined()
  expect(menu.consume(respond('stay', 2), mode)?.toString()).toBe('\r')
  expect(menu.current(working, 3)).toBeUndefined()
  menu.observe('this one needs your approval\rDo you want to proceed?\r❯ No\r Yes\rtab to amend · esc to cancel')
  const binary = menu.current(working, 4)!
  expect(binary.kind).toBe('binary')
  expect(menu.consume(respond('down', 4), binary)?.toString()).toBe('\x1b[B')
  expect(menu.consume(respond('confirm', 4), binary)).toBeUndefined()
  menu.observe('other output')
  expect(menu.current(working, 5)).toBeUndefined()
  menu.observe('❯ Yes')
  expect(menu.current({ ...question, kind: 'auth' }, 6)).toBeUndefined()
  expect(menu.consume(respond('confirm', 6), menu.current(working, 6)!)?.toString()).toBe('\r')
  expect(menu.current(working, 7)).toBeUndefined()
})

it('自定义答案仅粘贴单行，同一发送 ID 和新帧才能确认，换工具后失效', () => {
  const menu = new ClaudeDecision()
  menu.hook({ name: 'PreToolUse', toolName: 'AskUserQuestion' })
  const initial = menu.current(question, 1)!
  for (const text of ['text: ', 'text:x\r', 'text:x\x1b[201~', 'text:' + 'a'.repeat(257), 'submitText']) {
    expect(menu.consume(respond(text, 1), initial)).toBeUndefined()
  }
  expect(menu.consume(respond('text:测试', 1), initial)?.toString()).toBe('\x1b[200~测试\x1b[201~')
  expect(menu.current(question, 1)).toBeUndefined()
  const next = menu.current(question, 2)!
  expect(menu.consume(respond('submitText', 2, 'b'), next)).toBeUndefined()
  expect(menu.consume(respond('submitText', 2), next)?.toString()).toBe('\r')
  menu.hook({ name: 'PostToolUse', toolName: 'AskUserQuestion' })
  expect(menu.current(question, 3)).toBeUndefined()
})

it.each(['1', '3', 'cancel'])('编号审批 %s 只发送对应的一次输入', (value) => {
  const menu = new ClaudeDecision()
  const status = { ...question, kind: 'permission' as const }
  menu.hook({ name: 'PermissionRequest', toolName: 'Write' })
  expect(menu.current(working, 1)).toBeUndefined()
  expect(menu.current(question, 1)).toBeUndefined()
  const gate = menu.current(status, 1)!
  expect(menu.consume(respond(value, 1), gate)?.toString()).toBe(value === 'cancel' ? '\x1b' : value)
  expect(menu.current(status, 2)).toBeUndefined()
})

const resumeMenu = "\x1b[1mThis session is 1h 14m old and 327.8k tokens.\x1b[0m\r\n\x1b[2mResuming the full session uses a lot of your usage limits.\x1b[0m\r\n" +
  "\x1b[34m❯\x1b[0m\x1b[1C1. Resume from summary (instant, recommended)\r\n  2. Resume full session as-is\r\n  3. Don't ask again\r\n\x1b[2menter to confirm · esc to cancel\x1b[0m\x1b[?25h"
const idle: TermAgentStatus = { state: 'idle', source: 'output' }

it('恢复方式菜单只接受三个编号，分块输出同样识别，作答后关闭', () => {
  const menu = new ClaudeDecision()
  // 控制序列可能被分块截断。
  for (const part of resumeMenu.match(/[^]{1,7}/gu)!) menu.observe(part)
  expect(menu.current({ state: 'working', source: 'hook' }, 1)).toBeUndefined()
  const gate = menu.current(idle, 1)!
  expect(gate).toEqual({ kind: 'menu', seq: 1 })
  for (const value of ['cancel', '4', 'confirm', 'text:1']) expect(menu.consume(respond(value, 1), gate)).toBeUndefined()
  expect(menu.consume(respond('2', 1), gate)?.toString()).toBe('2')
  expect(menu.current(idle, 2)).toBeUndefined()
})

it('终端里移动光标不关闭恢复方式菜单，其他按键后不再代发', () => {
  const menu = new ClaudeDecision()
  menu.observe(resumeMenu)
  menu.takeOver('\x1b[B')
  menu.observe('\x1b[5;1H ')
  expect(menu.current(idle, 2)?.kind).toBe('menu')
  menu.takeOver('\r')
  expect(menu.current(idle, 3)).toBeUndefined()
  menu.observe(resumeMenu.replace('Resume full session as-is', 'Other'))
  expect(menu.menuOpen).toBe(false)
})
