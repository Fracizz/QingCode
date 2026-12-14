import { afterEach, expect, it, vi } from 'vitest'
import type { TerminalChatReadResult } from '../../protocol/src/terminalChat'
import { createTerminalChat, type TerminalChatState } from './terminalChat'
import { customAnswerEcho, terminalDecision } from './terminalDecision'
import { readTerminalPanel } from './terminalLive'

const divider = '─'.repeat(46)
const question = [divider, '  Ask · 水果', '  选什么？', '  ❯ 1. 苹果', '       苹果', '    2. 梨',
  '    3. Type something else', '  enter to select · esc to cancel']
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
