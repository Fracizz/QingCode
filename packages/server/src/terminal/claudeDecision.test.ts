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

// 2.1.354 在工作树里启动时的原始输出，仅缩短路径。
const trustMenu = '\x1b[38;2;255;193;7m\r\n────────────\x1b[1m\x1b[3;2HTrust\x1b[1Cthis\x1b[1Crepository?\x1b[m\x1b[2m\x1b[5;2H│\x1b[22m\x1b[1m\x1b[1CD:/code/app\x1b[22m' +
  '\x1b[2m\x1b[6;2H│\x1b[38;2;168;168;168m\x1b[22m\x1b[1COpened\x1b[1Cfrom\x1b[1CD:\\code\\app-dev\x1b[m\x1b[8;2HFiles\x1b[1Chere\x1b[1Ccan\x1b[1Crun\x1b[1Ccode\x1b[1Cwithout\x1b[1Casking.' +
  '\x1b]8;id=u-1;https://code.claude.com/docs/en/permissions\x1b\\\x1b[1CLearn more\x1b[38;2;177;185;249m\x1b]8;;\x1b\\\x1b[10;2H❯\x1b[1CNo,\x1b[1Cexit\x1b[m\x1b[11;4HYes,\x1b[1CI\x1b[1Ctrust\x1b[1Cthis\x1b[1Crepository' +
  '\x1b[38;2;168;168;168m\x1b[13;2Henter\x1b[1Cto\x1b[1Cconfirm\x1b[1C·\x1b[1Cesc\x1b[1Cto\x1b[1Ccancel'
const cursorOnYes = '\x1b[m\x1b[10;2H \x1b[1CNo, exit\x1b[38;2;177;185;249m\x1b[11;2H❯\x1b[1CYes, I trust this repository'
const cursorOnNo = '\x1b[m\x1b[38;2;177;185;249m\x1b[10;2H❯\x1b[1CNo, exit\x1b[m\x1b[11;2H \x1b[1CYes, I trust this repository'

it('信任菜单看到光标移到 Yes 后才接受确认，其他按键一律拒绝', () => {
  const menu = new ClaudeDecision()
  for (const part of trustMenu.match(/[^]{1,7}/gu)!) menu.observe(part)
  expect(menu.current(question, 1)).toBeUndefined()
  const gate = menu.current(undefined, 1)!
  expect(gate).toEqual({ kind: 'trust', seq: 1 })
  for (const value of ['confirm', '1', 'yes', 'up', 'text:y']) expect(menu.consume(respond(value, 1), gate)).toBeUndefined()
  expect(menu.consume(respond('down', 1), gate)?.toString()).toBe('\x1b[B')
  // 还没重绘，不能按移动前的画面确认。
  const waiting = menu.current(idle, 2)!
  expect(menu.consume(respond('confirm', 2), waiting)).toBeUndefined()
  menu.observe(cursorOnYes)
  const moved = menu.current({ state: 'working', source: 'output' }, 3)!
  expect(menu.consume(respond('down', 3), moved)).toBeUndefined()
  expect(menu.consume(respond('confirm', 3), moved)?.toString()).toBe('\r')
  expect(menu.menuOpen).toBe(false)
  expect(menu.current(idle, 4)).toBeUndefined()
})

it('信任菜单可以直接退出，跟随终端里移动的光标，用户在终端作答后不再代发', () => {
  const menu = new ClaudeDecision()
  menu.observe(trustMenu)
  menu.takeOver('\x1b[B')
  menu.observe(cursorOnYes)
  menu.takeOver('\x1b[A')
  menu.observe(cursorOnNo)
  const gate = menu.current(idle, 1)!
  expect(menu.consume(respond('confirm', 1), gate)).toBeUndefined()
  expect(menu.consume(respond('cancel', 1), gate)?.toString()).toBe('\x1b')
  const other = new ClaudeDecision()
  other.observe(trustMenu)
  other.takeOver('\r')
  expect(other.current(idle, 1)).toBeUndefined()
})

it.each([
  ['同时信任主目录', 'repository?', 'repository and your home folder?'],
  ['选项文案变化', 'exit', 'leave'],
])('不识别其他信任询问（%s）', (_, from, to) => {
  const menu = new ClaudeDecision()
  menu.observe(trustMenu.replace(from, to))
  expect(menu.menuOpen).toBe(false)
})

const switchMenu = (setting: 'model' | 'effort', target: string) => [
  '\x1b[33m' + '─'.repeat(104), setting === 'model' ? 'Switch model?' : 'Change effort level?', '\x1b[2mYour next response will be slower and use more tokens\x1b[m', '',
  `This conversation is cached for the current ${setting === 'model' ? 'model' : 'effort level'}. Switching to \x1b[1m${target}\x1b[22m means the full`, 'history gets re-read.', '',
  `\x1b[94m❯ 1. Yes, switch to ${target}\x1b[m`, '  2. No, go back', '', 'enter to confirm · esc to cancel\x1b[?25h'].join('\r\n')

it.each([['model', 'Opus 5.6'], ['model', 'Opus 5.6 (1M context)'], ['effort', 'high']] as const)('重读历史确认框只接受两个编号，作答后关闭（%s %s）', (setting, target) => {
  const menu = new ClaudeDecision()
  // 正文里引用过同一段文字，或同一确认框重画过，都只看末尾。
  menu.observe(switchMenu(setting, target))
  for (const part of switchMenu(setting, target).match(/[^]{1,7}/gu)!) menu.observe(part)
  expect(menu.current({ state: 'working', source: 'hook' }, 1)).toBeUndefined()
  const gate = menu.current({ state: 'done', source: 'hook' }, 1)!
  expect(gate).toEqual({ kind: 'menu', seq: 1 })
  for (const value of ['cancel', '3', 'confirm', 'text:1']) expect(menu.consume(respond(value, 1), gate)).toBeUndefined()
  expect(menu.consume(respond('2', 1), gate)?.toString()).toBe('2')
  expect(menu.current(idle, 2)).toBeUndefined()
})

it.each([
  ['边框没有重绘', switchMenu('model', 'Opus 5.6').replace(/─+/u, '旧正文'), true],
  ['正文省略与原位置相同的字符', switchMenu('model', 'Opus 5.6').replace('Switch model', 'Swtch modl').replace('conversation', 'cnverstion').replace('response', 'rspose'), true],
  ['选项缺字', switchMenu('model', 'Opus 5.6').replace('Yes, switch', 'Yes, swtch'), false],
  ['两处目标不同', switchMenu('model', 'Opus 5.6').replace('Yes, switch to Opus 5.6', 'Yes, switch to Haiku 5.5'), false],
  ['标题与内容不符', switchMenu('model', 'Opus 5.6').replace('Switch model?', 'Allow access?'), false],
  ['未知强度', switchMenu('effort', 'auto'), false],
  ['之后还有输出', switchMenu('model', 'Opus 5.6') + '\r\n❯ ', false],
])('重读历史确认框按末尾完整内容识别：%s', (_, output, open) => {
  const menu = new ClaudeDecision()
  menu.observe(output)
  expect(menu.menuOpen).toBe(open)
})
