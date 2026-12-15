import { afterEach, expect, it, vi } from 'vitest'
import type { TerminalChatReadResult } from '../../protocol/src/terminalChat'
import { createTerminalChat, type TerminalChatState } from './terminalChat'
import { customAnswerEcho, terminalDecision } from './terminalDecision'
import { panelIdentity, readTerminalPanel, withLiveCountdown } from './terminalLive'

const divider = '─'.repeat(46)
const question = [divider, '  Ask · 水果', '  选什么？', '  ❯ 1. 苹果', '       苹果', '    2. 梨',
  '    3. Type something else', '  enter to select · esc to cancel']
const windowsEditor = [divider, '  Ask · 菜单表现', '  手机 Claude 终端聊天的菜单是什么样？',
  '    1. 滑到底也没有', '       完全读不到技能', '    2. 滑动后能看到', '       技能排在后面', '    3. 没试过',
  '  ❯ 4. Type something else', '  ↑/↓ to navigate · enter to submit · ctrl+g to edit in Notepad · esc to cancel']
const windowsAnswer = '输入后 无法显示技能的样式'
const approval = [divider, ' Create file', ' test.txt', '  1 example', ' Do you want to create test.txt?',
  ' ❯ 1. Yes', '   2. Yes, and switch to accept edits', '      for this session', '   3. No', ' tab to amend · esc to cancel']
const page = (kind: 'question' | 'permission' = 'question'): TerminalChatReadResult => ({
  status: { state: 'blocked', source: 'hook', kind }, revision: 'r1', decision: { kind, seq: 7 }, writable: true, entries: [],
})
const view = (lines: string[], data = page()) => {
  const panel = readTerminalPanel(lines, data.status)
  return panel && terminalDecision(panel, data)
}

afterEach(() => vi.useRealTimers())

it('审批保留完整范围，拒绝选项、菜单底栏、目标能力或完整请求缺失均退回只读', () => {
  const data = page('permission')
  expect(view(approval, data)).toMatchObject({
    kind: 'permission', detail: expect.stringContaining('test.txt'), options: [
      { value: '1', label: '允许本次操作' },
      { value: '2', label: 'Yes, and switch to accept edits', description: 'for this session' },
      { value: '3', label: '拒绝' },
    ],
  })
  expect(view(approval.slice(0, -1), data)).toBeUndefined()
  expect(view(approval.filter((row) => !row.includes('3. No')), data)).toBeUndefined()
  expect(view(approval.filter((row) => !row.includes('Do you want')), data)).toBeUndefined()
  expect(view(approval, { ...data, decision: undefined })).toBeUndefined()
  expect(view(approval, { ...data, writable: false })).toBeUndefined()
  expect(view(approval, page())).toBeUndefined()
})

it.each([
  { options: ['❯ No', '  Yes'], selected: 'no' },
  { options: ['  No', '❯ Yes'], selected: 'yes' },
])('Auto 单次审批识别窄屏折行的确认问题，同时核对完整页尾（$selected）', ({ options, selected }) => {
  const data: TerminalChatReadResult = { ...page('permission'), decision: { kind: 'binary', seq: 7 } }
  const frame = [divider, ' Tool use', ' Bash(build project)', ' this one needs', ' your approval',
    ' Do you want to', ' proceed?', ...options, ' tab to amend · esc', ' to cancel']
  const card = view(frame, data)
  expect(card).toMatchObject({ kind: 'permission', detail: expect.stringContaining('Do you want to proceed?') })
  expect(card?.options.find((option) => option.selected)?.value).toBe(selected)
  expect(view(frame.slice(0, -1), data)).toBeUndefined()
  expect(view([...frame, '⏺ New output'], data)).toBeUndefined()
  expect(view([...frame, divider, '❯ ', divider], data)).toBeUndefined()
  expect(view(frame, page('permission'))).toBeUndefined()
})

it('交互式提问的选项和勾选状态以当前屏幕为准，下一题和最终提交必须分开', () => {
  expect(view(question)).toMatchObject({ singleChoice: true, screenSeq: 7,
    options: [{ label: '苹果' }, { label: '梨' }, { label: '自定义回答', other: true }] })
  const multi = [divider, '  Ask  水果 ✔   季节   Submit', '  选择水果', '  ❯ 1. [ ] 苹果', '    2. [✔] 梨',
    '    3. [ ] Type something else', '       Next', '  space to toggle · esc to cancel']
  expect(view(multi)).toMatchObject({ multi: true, next: true, options: [{ checked: false }, { checked: true }, { checked: false }] })
  expect(view([divider, '  Ask  水果 ✔   季节 ✔   Submit', '  水果: 梨', '  季节: 秋',
    '  ❯ 1. Submit answers', '    2. Cancel', '  enter to select · esc to cancel'])).toMatchObject({
    detail: expect.stringContaining('季节: 秋'), options: [{ value: '1', label: '提交回答' }, { value: '2', label: '取消' }],
  })
  const single = [divider, '  Ask · 水果', '  选择水果', '    1. [ ] 苹果', '    2. [✔] 梨',
    '  ❯    Submit', '  enter to confirm · esc to cancel']
  expect(view(single)).toMatchObject({ multi: true, confirm: '提交回答', review: false })
})

it('自定义回答仅接受同一提问下的完整回显', () => {
  const lines = [divider, '  Ask · 水果', '  水果？', '    1. 苹果', '  ❯ 2. Type something else',
    '  enter to submit · ctrl+g to edit in Vim ·', '  esc to cancel']
  expect(view(lines)?.custom).toBe(true)
  const before = readTerminalPanel(lines, page().status)!.text
  const after = before.replace('Type something else', '梨')
  expect(customAnswerEcho(before, after, '梨')).toBe(true)
  expect(customAnswerEcho(before, after, '梨子')).toBe(false)
  expect(customAnswerEcho(before, after.replace('水果？', '其他？'), '梨')).toBe(false)
})

it('Windows 自定义选项和窄屏折行保持结构化卡片，已有回答可直接确认', () => {
  expect(view(windowsEditor)).toMatchObject({ title: '菜单表现', custom: true, backToOptions: true, options: [] })
  const wrapped = [...windowsEditor.slice(0, -2), '  ❯ 4. 输入后', '       无法显示技能的样式',
    '  ↑/↓ to navigate · enter to', '  submit · ctrl+g to edit in', '  Notepad · esc to cancel']
  expect(view(wrapped)).toMatchObject({ custom: false, customText: '输入后\n  无法显示技能的样式', confirm: '提交回答' })
  const original = readTerminalPanel(windowsEditor, page().status)!.text
  const echo = readTerminalPanel(wrapped, page().status)!.text
  expect(customAnswerEcho(original, echo, windowsAnswer)).toBe(true)
  expect(customAnswerEcho(original.replace('↑/↓ to navigate · ', ''), echo, windowsAnswer)).toBe(true)
  expect(customAnswerEcho(original, echo, windowsAnswer + '？')).toBe(false)
  expect(customAnswerEcho(original, echo.replace('技能排在后面', '技能排在前面'), windowsAnswer)).toBe(false)
  expect(customAnswerEcho(original, echo.replace('❯ 4.', '❯ 3.'), windowsAnswer)).toBe(false)
  expect(view(wrapped.slice(0, -1))).toBeUndefined()
})

it.each(['完整回显', '已经填入', '部分回显'])('Windows 自定义回答的提交核对（%s）', async (scenario) => {
  vi.useFakeTimers()
  let seq = 7
  let revision = 'r1'
  const alreadyEchoed = scenario === '已经填入'
  const partial = scenario === '部分回显'
  const echoed = windowsEditor.map((row) => row.replace('Type something else', partial ? windowsAnswer.slice(0, 3) : windowsAnswer))
  let lines = alreadyEchoed ? echoed : windowsEditor
  const input = vi.fn(async ({ text }: { text?: string }) => {
    if (text === 'text:' + windowsAnswer) lines = echoed
    seq++
    revision = 'r' + seq
    return { revision }
  })
  let current!: TerminalChatState
  const chat = createTerminalChat({ input, screenSeq: () => seq,
    read: async () => ({ ...page(), revision, decision: { kind: 'question', seq } }) },
  () => lines, (next) => { current = next }, { termId: 'term', sessionId: 's' })
  chat.start()
  await vi.advanceTimersByTimeAsync(1500)
  expect(current.decision).toBeDefined()
  const sent = chat.respond!(current.decision!, alreadyEchoed ? 'confirm' : 'text:' + windowsAnswer)
  await vi.advanceTimersByTimeAsync(partial ? 3700 : 350)
  await sent
  const calls = [expect.objectContaining({ revision: 'r1', decisionSeq: 7, text: alreadyEchoed ? 'confirm' : 'text:' + windowsAnswer })]
  if (!partial && !alreadyEchoed) calls.push(expect.objectContaining({ revision: 'r8', decisionSeq: 8, text: 'submitText' }))
  expect(input.mock.calls.map(([params]) => params)).toEqual(calls)
  expect(current.error).toBe(partial ? '未确认本次操作，请核对最新面板。' : null)
  chat.dispose()
})

it('卡片没有自动输入。屏幕变化、连续点击和旧卡片不会重复提交，权限选择只送一个编号', async () => {
  vi.useFakeTimers()
  const data = page('permission')
  const input = vi.fn(async () => ({ revision: 'r2' }))
  let current!: TerminalChatState
  let seq = 7
  const chat = createTerminalChat({ input, read: async () => data, screenSeq: () => seq },
    () => approval, (next) => { current = next }, { termId: 'term', sessionId: 's' })
  chat.start()
  await vi.advanceTimersByTimeAsync(1500)
  const card = current.decision!
  expect(card.kind).toBe('permission')
  expect(input).not.toHaveBeenCalled()
  await chat.respond!(card, '4')
  seq = 8
  await chat.respond!(card, '1')
  expect(input).not.toHaveBeenCalled()
  data.decision!.seq = seq
  data.revision = 'new'
  await vi.advanceTimersByTimeAsync(1300)
  await chat.respond!(card, '1')
  expect(input).not.toHaveBeenCalled()
  const send = chat.respond!(current.decision!, '3')
  await chat.respond!(current.decision!, '3')
  data.decision = undefined
  await vi.advanceTimersByTimeAsync(300)
  await send
  expect(input).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ decisionSeq: 8, revision: 'new', action: 'respond', text: '3' }))
  chat.dispose()
})

it('CLI 重绘推高帧号时保持同一张卡片，点选前自动补读本帧的凭据', async () => {
  vi.useFakeTimers()
  const input = vi.fn(async () => ({ revision: 'r1' }))
  let current!: TerminalChatState
  let seq = 7
  // 服务端的凭据来自上一次回读时的帧号，重绘后会落后于屏幕。
  let gateSeq = 7
  const chat = createTerminalChat(
    { input, read: async () => ({ ...page('question'), decision: { kind: 'question', seq: gateSeq } }), screenSeq: () => seq },
    () => question, (next) => { current = next }, { termId: 'term', sessionId: 's' })
  chat.start()
  await vi.advanceTimersByTimeAsync(1500)
  const card = current.decision!
  expect(card.kind).toBe('question')
  // 重绘：帧号推进、面板内容不变，卡片原样保留，不退回只读面板。
  seq = 9
  await vi.advanceTimersByTimeAsync(1300)
  expect(current.decision).toBe(card)
  expect(current.panel?.kind).toBe('question')
  // 点选时服务端已能给出本帧凭据：自动补读后照常提交。
  gateSeq = 9
  const send = chat.respond!(card, '2')
  await vi.advanceTimersByTimeAsync(300)
  await send
  expect(input).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ decisionSeq: 9, action: 'respond', text: '2' }))
  chat.dispose()
})

it('审批倒计时逐秒重绘时保持同一张卡片，说明显示当前剩余时间，点选遇到新帧自动重试', async () => {
  vi.useFakeTimers()
  let left = 31
  let seq = 7
  // 先让目标凭据落后于屏幕，点选时再跟上。
  let synced = false
  let current!: TerminalChatState
  const rows = () => [divider, ' Bash command', ' rm -f "$S"/*.py', ' Dangerous rm operation',
    ` ⚠ Claude Code will automatically block this request in 0:${left}, to avoid holding up an unattended session`,
    ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' tab to amend · ctrl+x r to report unwanted prompt · esc to cancel']
  const tick = () => { left--; seq++ }
  const input = vi.fn(async ({ decisionSeq }: { decisionSeq?: number }) => {
    if (input.mock.calls.length === 1) tick()
    if (decisionSeq !== seq) throw new Error('旧帧')
    return { revision: 'r2' }
  })
  const chat = createTerminalChat(
    { input, read: async () => ({ ...page('permission'), decision: { kind: 'permission', seq: synced ? seq : 7 } }), screenSeq: () => seq },
    rows, (next) => { current = next }, { termId: 'term', sessionId: 's' })
  chat.start()
  await vi.advanceTimersByTimeAsync(1500)
  const card = current.decision!
  expect(card.detail).toContain('0:31')
  for (let i = 0; i < 5; i++) {
    tick()
    await vi.advanceTimersByTimeAsync(1300)
    expect(current.decision).toBe(card)
    expect(withLiveCountdown(card.detail, current.panel?.text)).toContain(`in 0:${left},`)
  }
  synced = true
  const send = chat.respond!(card, '1')
  await vi.advanceTimersByTimeAsync(500)
  await send
  expect(input.mock.calls.map(([{ decisionSeq }]) => decisionSeq)).toEqual([12, 13])
  expect(current.error).toBeNull()
  chat.dispose()
})

it.each([
  [' tab to amend · ctrl+x r to report', ' unwanted prompt · esc to cancel'],
  [' tab to amend · ctrl+x r to', ' report unwanted prompt · esc', ' to cancel'],
  [' tab to amend ·', ' ctrl+x r to report unwanted prompt ·', ' esc to cancel'],
])('审批底栏在窄屏任意位置折行时仍可在聊天里点选', (...footer) => {
  const rows = [divider, ' Bash command', ' rm -f "$S"/*.py', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ...footer]
  expect(view(rows, page('permission'))?.options).toEqual([
    { value: '1', label: '允许本次操作', selected: true }, { value: '2', label: '拒绝', selected: false },
  ])
  expect(view(rows.slice(0, -1), page('permission'))).toBeUndefined()
})

it('倒计时以外的内容变化仍视为新面板', () => {
  const text = (command: string, time: string) => `${command}\nwill automatically block this request\nin ${time}, to avoid`
  expect(panelIdentity(text('rm a', '1:00'))).toBe(panelIdentity(text('rm a', '0:59')))
  expect(panelIdentity(text('rm a', '1:00'))).not.toBe(panelIdentity(text('rm b', '1:00')))
  // 命令正文里的同样句子不参与忽略。
  expect(panelIdentity(text('echo automatically stop in 0:10', '0:30'))).not.toBe(panelIdentity(text('echo automatically stop in 0:20', '0:30')))
  expect(withLiveCountdown('无倒计时', text('rm a', '0:30'))).toBe('无倒计时')
})

it('补读后仍对不上本帧时不提交，提示用户核对', async () => {
  vi.useFakeTimers()
  const input = vi.fn(async () => ({ revision: 'r1' }))
  let current!: TerminalChatState
  let seq = 7
  const chat = createTerminalChat(
    { input, read: async () => ({ ...page('question'), decision: { kind: 'question', seq: 7 } }), screenSeq: () => seq },
    () => question, (next) => { current = next }, { termId: 'term', sessionId: 's' })
  chat.start()
  await vi.advanceTimersByTimeAsync(1500)
  const card = current.decision!
  seq = 9
  await vi.advanceTimersByTimeAsync(1300)
  await chat.respond!(card, '2')
  await vi.advanceTimersByTimeAsync(300)
  expect(input).not.toHaveBeenCalled()
  expect(current.error).toBe('未确认本次操作，请核对最新面板。')
  chat.dispose()
})

it('多选自定义答案先聚焦，输入后须完整回显并勾选，避免直接选择占位符', () => {
  const lines = [divider, '  Ask · 口味', '  选哪些？', '  ❯ 1. [✔] 苹果', '    2. [ ] 梨',
    '    3. [ ] Type something else', '       Submit', '  space to toggle · esc to cancel']
  expect(view(lines)?.options.at(-1)?.value).toBe('focusOther:2')
  const editing = [...lines.slice(0, 3), '    1. [✔] 苹果', '    2. [ ] 梨', '  ❯ 3. [ ] Type something else',
    '       Submit', '  enter to confirm · ctrl+g to edit in Vim ·', '  esc to cancel']
  expect(view(editing)).toMatchObject({ custom: true, multi: true })
  const before = readTerminalPanel(editing, page().status)!.text
  expect(customAnswerEcho(before, before.replace('[ ] Type something else', '[✔] 柠檬'), '柠檬')).toBe(true)
  expect(customAnswerEcho(before, before.replace('Type something else', '柠檬'), '柠檬')).toBe(false)
})
