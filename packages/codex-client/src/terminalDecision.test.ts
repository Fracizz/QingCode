import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TerminalChatReadResult } from '../../protocol/src/terminalChat'
import { createTerminalChat, type TerminalChatState } from './terminalChat'
import { customAnswerEcho, decisionValueAllowed, terminalDecision, terminalDecisionId } from './terminalDecision'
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

describe('等待回答时终端不停重绘', () => {
  function mount(repaintScreen?: () => void) {
    vi.useFakeTimers()
    const world = { seq: 7, gateSeq: 7, revision: 'r1', lines: question as string[] | null, status: page().status, fail: false, gate: true }
    const shown: (string | undefined)[] = []
    let current!: TerminalChatState
    let parsed = () => {}
    const input = vi.fn(async (_: { decisionSeq?: number; text?: string }) => ({ revision: world.revision }))
    const chat = createTerminalChat({
      input, repaintScreen, screenSeq: () => world.seq,
      subscribeScreen: (listener) => { parsed = listener; return () => {} },
      read: async () => {
        if (world.fail) throw new Error('断线')
        return { ...page(), status: world.status, revision: world.revision,
          decision: world.gate ? { kind: 'question', seq: world.gateSeq } : undefined }
      },
    }, () => world.lines, (next) => {
      current = next
      if (next.blocked) shown.push(next.decision ? 'card' : next.panel ? 'raw' : 'none')
    }, { termId: 'term', sessionId: 's' })
    chat.start()
    return { world, shown, input, chat, state: () => current,
      draw: async (lines: string[] | null = world.lines) => {
        world.lines = lines
        world.seq++
        parsed()
        await vi.advanceTimersByTimeAsync(20)
      } }
  }

  it('首次出现时屏幕已比凭据新，也直接显示卡片', async () => {
    const { world, shown, chat, state } = mount()
    world.seq = 9
    await vi.advanceTimersByTimeAsync(50)
    expect(state().decision?.kind).toBe('question')
    expect(shown).not.toContain('raw')
    chat.dispose()
  })

  // 取自实际截图：选项行混入上一屏的提示和输入框边框。
  const residue = [divider, '  Ask  发布版本   旧草稿   Submit', '  这次要打包发布的 0.0.13 是哪种版本？',
    '  ❯ 1. 正式版 0.0.13ll-github-app to tag @claude in your GitHub issues and PRs', '       发布为最新正式版。',
    '    2. 测试版 0.0.13-beta.13', '───────发布为预发布版本，不影响正式版用户。─────────────',
    '    3. 只打包不发布', '  ─────构建 beta 安装包，不动 GitHub。──────────',
    '    4. Type something else', '  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel']
  const clean = residue.map((row) => row.replace(/ll-github-app.*$/u, '').replace(/^\s*─+(?=\S)(?!─)/u, '       ').replace(/─+$/u, '')).with(0, divider)

  it('选项夹着上一屏残留时自动整屏重绘一次，其间不显示终端原文，重绘后显示卡片', async () => {
    const repaint = vi.fn()
    const { world, shown, chat, state, draw } = mount(repaint)
    world.lines = residue
    await vi.advanceTimersByTimeAsync(50)
    expect(repaint).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(400)
    expect(repaint).toHaveBeenCalledOnce()
    await draw(clean)
    expect(state().decision?.options.map(({ label }) => label)).toEqual(['正式版 0.0.13', '测试版 0.0.13-beta.13', '只打包不发布', '自定义回答'])
    expect(shown).not.toContain('raw')
    chat.dispose()
  })

  it('残留没有破坏选项结构时先显示卡片，重绘后换成干净的文字', async () => {
    const repaint = vi.fn()
    const { world, chat, state, draw } = mount(repaint)
    world.lines = clean.with(5, clean[5] + '─────────')
    await vi.advanceTimersByTimeAsync(500)
    expect(state().decision).toBeDefined()
    expect(repaint).toHaveBeenCalledOnce()
    await draw(clean)
    expect(state().decision?.options[1]?.label).toBe('测试版 0.0.13-beta.13')
    chat.dispose()
  })

  it('重绘后仍认不出时显示终端原文，不反复重绘；正常面板不重绘', async () => {
    const repaint = vi.fn()
    const stuck = mount(repaint)
    stuck.world.lines = residue
    await vi.advanceTimersByTimeAsync(10_000)
    expect(repaint).toHaveBeenCalledOnce()
    expect(stuck.state()).toMatchObject({ decision: undefined, panel: { kind: 'question' } })
    stuck.chat.dispose()
    const normal = mount(repaint)
    await vi.advanceTimersByTimeAsync(5000)
    expect(normal.state().decision).toBeDefined()
    expect(repaint).toHaveBeenCalledOnce()
    normal.chat.dispose()
  })

  it('屏幕落后于凭据时不据旧画面显示卡片', async () => {
    const { world, chat, state, draw } = mount()
    world.seq = 5
    await vi.advanceTimersByTimeAsync(50)
    expect(state().decision).toBeUndefined()
    await draw()
    await draw()
    expect(state().decision?.kind).toBe('question')
    chat.dispose()
  })

  it('读屏为空、残帧、通知换输入版本和偶尔回读失败时都不退回终端原文，卡片标识不变', async () => {
    const { world, shown, chat, state, draw } = mount()
    await vi.advanceTimersByTimeAsync(50)
    const id = terminalDecisionId(state().decision!)
    shown.length = 0
    // 回读时 xterm 还在解析。
    world.lines = null
    await vi.advanceTimersByTimeAsync(3000)
    await draw(question)
    // 重绘到一半，面板缺少底栏或整个读不出。
    await draw(question.slice(0, -1))
    await draw([''])
    await draw(question)
    // 空闲通知换了输入版本，圆点又恰好闪烁。
    world.revision = 'r2'
    world.gateSeq = world.seq
    world.seq++
    await vi.advanceTimersByTimeAsync(1300)
    expect(state().decision?.revision).toBe('r2')
    world.fail = true
    await vi.advanceTimersByTimeAsync(1300)
    await draw()
    world.fail = false
    await vi.advanceTimersByTimeAsync(1300)
    expect(new Set(shown)).toEqual(new Set(['card']))
    expect(terminalDecisionId(state().decision!)).toBe(id)
    chat.dispose()
  })

  it('一直认不出面板、连续回读失败或提问已结束时撤下卡片', async () => {
    const stuck = mount()
    await vi.advanceTimersByTimeAsync(50)
    await stuck.draw(question.slice(0, -1))
    expect(stuck.state().decision).toBeDefined()
    await vi.advanceTimersByTimeAsync(3000)
    expect(stuck.state()).toMatchObject({ decision: undefined, panel: { kind: 'question' } })
    stuck.chat.dispose()

    const offline = mount()
    await vi.advanceTimersByTimeAsync(50)
    offline.world.fail = true
    await vi.advanceTimersByTimeAsync(4000)
    expect(offline.state().decision).toBeUndefined()
    offline.chat.dispose()

    const ended = mount()
    await vi.advanceTimersByTimeAsync(50)
    ended.world.status = { state: 'working', source: 'hook' }
    ended.world.lines = null
    await vi.advanceTimersByTimeAsync(1300)
    expect(ended.state().decision).toBeUndefined()
    ended.chat.dispose()
  })

  it('点选连续遇到新帧时重新核对，只写出一次；作答后同样内容的提问是新卡片', async () => {
    const { world, input, chat, state, draw } = mount()
    await vi.advanceTimersByTimeAsync(50)
    const card = state().decision!
    input.mockImplementation(async ({ decisionSeq }) => {
      if (input.mock.calls.length < 4) world.gateSeq = ++world.seq
      if (decisionSeq !== world.seq) throw new Error('旧帧')
      world.revision = 'r2'
      world.gate = false
      return { revision: 'r2' }
    })
    const sent = chat.respond!(card, '2')
    await vi.advanceTimersByTimeAsync(500)
    await sent
    expect(input.mock.calls.map(([{ decisionSeq }]) => decisionSeq)).toEqual([7, 8, 9, 10])
    expect(state().error).toBeNull()
    // CLI 还没画出下一题时保留原卡片，不闪出终端原文。
    expect(state().decision).toBe(card)
    world.gate = true
    world.gateSeq = world.seq + 1
    await draw()
    await vi.advanceTimersByTimeAsync(1300)
    expect(terminalDecisionId(state().decision!)).not.toBe(terminalDecisionId(card))
    chat.dispose()
  })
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

const resume = [divider, '  This session is 1h 14m old and 327.8k tokens.', '',
  '  Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.', '',
  '❯ 1. Resume from summary (instant, recommended)', '  2. Resume full session as-is', "  3. Don't ask again", '',
  '  enter to confirm · esc to cancel']
const idle = (decision?: TerminalChatReadResult['decision']): TerminalChatReadResult => ({
  status: { state: 'idle', source: 'hook' }, revision: 'r1', decision, writable: true, entries: [],
})

it('恢复方式菜单逐字核对后提供三个选项，窄屏折行同样识别', () => {
  const data = idle({ kind: 'menu', seq: 7 })
  const card = view(resume, data)
  expect(card).toMatchObject({ kind: 'menu', screenSeq: 7, detail: expect.stringContaining('1h 14m'),
    options: [{ value: '1', label: '从摘要恢复' }, { value: '2', label: '恢复完整对话' }, { value: '3', label: '不再询问' }] })
  expect(card?.detail).toContain('327.8k')
  // Esc 的结果没有文档说明，不从聊天发送。
  expect(decisionValueAllowed(card!, 'cancel')).toBe(false)
  const narrow = [divider, '  This session is 2d 3h old and 1.2m', '  tokens.', '  Resuming the full session uses a lot of',
    '  your usage limits. Resuming from a summary', '  uses less.', '  1. Resume from summary (instant,', '     recommended)',
    '❯ 2. Resume full session as-is', "  3. Don't ask again", '  enter to confirm · esc to', '  cancel']
  expect(view(narrow, data)).toMatchObject({ kind: 'menu', detail: expect.stringContaining('2d 3h') })
})

it('恢复方式菜单的目标能力、选项或页尾不符时不可点选，回到输入框后撤下', () => {
  const data = idle({ kind: 'menu', seq: 7 })
  expect(view(resume, idle())).toBeUndefined()
  expect(view(resume.slice(0, -1), data)).toBeUndefined()
  expect(view(resume.map((row) => row.replace('Resume full session as-is', 'Delete this session')), data)).toBeUndefined()
  expect(view([...resume, divider, '❯ ', divider, '  ? for shortcuts'], data)).toBeUndefined()
  expect(view(resume, { ...data, status: { state: 'working', source: 'hook' } })).toBeUndefined()
})

it.each([
  ['MCP 服务', [divider, '  New MCP server found in this project:', '  probe-srv', '    Use this MCP server',
    '    Use this and all future MCP servers in', '    this project', '  ❯ Continue without using this MCP server', '  enter to confirm · esc to reject']],
  ['外部导入', [divider, '  Allow external CLAUDE.md file imports?', '  External imports:', '    D:\\outside.md',
    '  ❯ No, disable external imports', '    Yes, allow external imports', '  enter to confirm · esc to disable']],
])('未适配的 CLI 菜单只读显示原文，不提供点选（%s）', (_, lines) => {
  const data = { ...idle({ kind: 'menu', seq: 7 }), status: { state: 'idle' as const, source: 'output' as const } }
  const panel = readTerminalPanel(lines, data.status)
  expect(panel).toMatchObject({ kind: 'menu', text: expect.stringContaining('❯') })
  expect(terminalDecision(panel!, data)).toBeUndefined()
})

const planPanel = (selected: number, options = ['Yes, and use auto mode', 'Yes, manually approve edits', 'Tell Claude what to change']) => [
  '▔'.repeat(44), '   Ready to code?', '   计划', ' ' + '─'.repeat(40), '   Would you like to proceed?', '     ',
  ...options.map((label, i) => `   ${i + 1 === selected ? '❯' : ' '} ${i + 1}. ${label}`),
  '        shift+tab to approve with this', '        feedback', '   ctrl+g to edit in Notepad · ', '   …6136cf3e.md · esc to cancel']

it('计划审批显示会话记录里的全文和原生选项，光标在意见输入框时只能去终端', () => {
  const data = page('permission')
  const read = (lines: string[], plan?: string) => terminalDecision(readTerminalPanel(lines, data.status)!, data, plan)
  expect(read(planPanel(1), '# 计划全文')).toMatchObject({ kind: 'plan', title: '批准计划', detail: '# 计划全文', cancel: '继续规划',
    options: [{ value: '1', label: '批准，使用自动模式' }, { value: '2', label: '批准，逐次确认编辑' }] })
  expect(read(planPanel(1))?.detail).toBe('请先在终端查看完整计划。')
  // 放开全部权限的选项保留 CLI 原文，不简化成普通批准。
  const bypass = 'Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session'
  expect(read(planPanel(1, [bypass, 'Yes, manually approve edits', 'No, keep planning']))?.options[0]?.label).toBe(bypass)
  expect(read(planPanel(3))).toBeUndefined()
  expect(read(planPanel(1, ['Yes, and use auto mode', 'Yes, manually approve edits', '2']))).toBeUndefined()
})

it('CLI 弹出恢复方式菜单时聊天显示卡片并发送所选编号，不再提示到终端检查', async () => {
  vi.useFakeTimers()
  let lines = resume
  let seq = 7
  const input = vi.fn(async () => {
    lines = [divider, '❯ ', divider]
    seq = 8
    return { revision: 'r2' }
  })
  let current!: TerminalChatState
  const chat = createTerminalChat({ input, screenSeq: () => seq,
    // 会话确认前 writable 为 false，菜单仍可作答。
    read: async () => seq === 7 ? { ...idle({ kind: 'menu', seq }), writable: false } : { ...idle(), revision: 'r2' } },
  () => lines, (next) => { current = next }, { termId: 'term', sessionId: 's' })
  chat.start()
  await vi.advanceTimersByTimeAsync(5000)
  expect(current).toMatchObject({ blocked: true, writable: false, notice: null, starting: false, decision: { kind: 'menu' } })
  const answered = chat.respond!(current.decision!, '1')
  await vi.advanceTimersByTimeAsync(1000)
  await answered
  expect(input).toHaveBeenCalledOnce()
  expect(input).toHaveBeenCalledWith(expect.objectContaining({ action: 'respond', text: '1', decisionSeq: 7, revision: 'r1' }))
  expect(current).toMatchObject({ blocked: false, writable: true, decision: undefined, panel: undefined })
  chat.dispose()
})

const trust = (cursor: 'no' | 'yes') => [divider, ' Trust this repository?', '', ' │ D:/code/app', ' │ Opened from D:\\code\\app-dev', '',
  ' Files here can run code without asking. Learn more', '', cursor === 'no' ? ' ❯ No, exit' : '   No, exit',
  cursor === 'yes' ? ' ❯ Yes, I trust this repository' : '   Yes, I trust this repository', '', ' enter to confirm · esc to cancel']

function trustChat(options: { cursor?: 'no' | 'yes'; moves?: boolean; supported?: boolean } = {}) {
  vi.useFakeTimers()
  const { cursor = 'no', moves = true, supported = true } = options
  const screen = { lines: trust(cursor), seq: 7, revision: 1, asking: true }
  const input = vi.fn(async ({ text }: { text?: string }) => {
    screen.revision++
    if (text === 'down' && moves) Object.assign(screen, { lines: trust('yes'), seq: screen.seq + 1 })
    if (text === 'cancel') Object.assign(screen, { lines: [...trust('no'), "Claude Code didn't start because this folder isn't trusted.", 'PS D:\\>'], seq: screen.seq + 1, asking: false })
    if (text === 'confirm') Object.assign(screen, { lines: [], seq: screen.seq + 1 })
    return { revision: 'r' + screen.revision }
  })
  const out: { state?: TerminalChatState } = {}
  const chat = createTerminalChat({ input, screenSeq: () => screen.seq,
    read: async () => ({ ...idle(supported && screen.asking && screen.lines.length ? { kind: 'trust', seq: screen.seq } : undefined), newChat: true,
      status: undefined, writable: false, revision: 'r' + screen.revision }) },
  () => screen.lines, (next) => { out.state = next }, { termId: 'term', sessionId: 's' })
  chat.start()
  return { chat, input, out }
}

it('信任询问显示仓库路径和两个选项，点一次信任后核对光标再确认', async () => {
  const { chat, input, out } = trustChat()
  // 用户考虑多久都不影响随后的启动等待。
  await vi.advanceTimersByTimeAsync(60_000)
  const card = out.state!.decision!
  expect(card).toMatchObject({ kind: 'menu', trust: true, title: 'Claude 询问是否信任此仓库', options: [{ value: 'yes', label: '信任此仓库' }, { value: 'no', label: '不信任并退出' }] })
  expect(card.detail).toContain('D:/code/app\n打开自 D:\\code\\app-dev\n')
  expect(out.state).toMatchObject({ blocked: true, notice: null, starting: false })
  const answered = chat.respond!(card, 'yes')
  await vi.advanceTimersByTimeAsync(1000)
  await answered
  expect(input.mock.calls.map(([p]) => p)).toEqual([
    expect.objectContaining({ action: 'respond', text: 'down', decisionSeq: 7, revision: 'r1' }),
    expect.objectContaining({ action: 'respond', text: 'confirm', decisionSeq: 8, revision: 'r2' }),
  ])
  expect(out.state).toMatchObject({ decision: undefined, panel: undefined, notice: null, starting: true, error: null })
  chat.dispose()
})

it.each([
  { name: '光标已在 Yes 上时直接确认', options: { cursor: 'yes' as const }, value: 'yes', sent: ['confirm'], notice: null },
  { name: '不信任只发 Esc', options: {}, value: 'no', sent: ['cancel'], notice: '未信任此目录，Claude 已退出。需要时请新建对话。' },
])('信任询问：$name', async ({ options, value, sent, notice }) => {
  const { chat, input, out } = trustChat(options)
  await vi.advanceTimersByTimeAsync(3000)
  const answered = chat.respond!(out.state!.decision!, value)
  await vi.advanceTimersByTimeAsync(1000)
  await answered
  expect(input.mock.calls.map(([p]) => p.text)).toEqual(sent)
  expect(out.state).toMatchObject({ decision: undefined, notice })
  chat.dispose()
})

it('光标没有移到 Yes 时不确认信任，提示用户核对', async () => {
  const { chat, input, out } = trustChat({ moves: false })
  await vi.advanceTimersByTimeAsync(3000)
  const answered = chat.respond!(out.state!.decision!, 'yes')
  await vi.advanceTimersByTimeAsync(19_000)
  await answered
  expect(input.mock.calls.map(([p]) => p.text)).toEqual(['down'])
  expect(out.state!.error).toBe('未确认本次操作，请核对最新面板。')
  chat.dispose()
})

it('旧目标不支持在聊天里选择信任时提示到终端', async () => {
  const { chat, out } = trustChat({ supported: false })
  await vi.advanceTimersByTimeAsync(3000)
  expect(out.state).toMatchObject({ decision: undefined, panel: undefined, notice: 'Claude 正在询问是否信任此目录，请到终端选择。' })
  chat.dispose()
})

it.each([
  { name: '参数里的计划', tools: [{ name: 'ExitPlanMode', plan: '# 参数' }], detail: '# 参数' },
  { name: '同批写入的计划文件', tools: [{ name: 'Write', plan: '# 文件' }, { name: 'ExitPlanMode' }], detail: '# 文件' },
  { name: '写入后又有修改', tools: [{ name: 'Write', plan: '# 旧' }, { name: 'Edit' }, { name: 'ExitPlanMode' }], detail: '请先在终端查看完整计划。' },
])('计划记录晚于面板到达时换成全文，不展示可能过期的计划（$name）', async ({ tools, detail }) => {
  vi.useFakeTimers()
  let loaded = false
  let current!: TerminalChatState
  const chat = createTerminalChat({ input: vi.fn(), screenSeq: () => 7,
    read: async () => ({ ...page('permission'),
      entries: loaded ? tools.map((tool, i) => ({ kind: 'tool' as const, id: 't' + i, toolId: 't' + i, ...tool })) : [] }) },
  () => planPanel(1), (next) => { current = next }, { termId: 'term', sessionId: 's' })
  chat.start()
  await vi.advanceTimersByTimeAsync(500)
  loaded = true
  await vi.advanceTimersByTimeAsync(5000)
  expect(current.decision).toMatchObject({ kind: 'plan', detail })
  chat.dispose()
})

it('批准计划后会话被自动命名，底栏下残留的带名边框不影响审批卡片', () => {
  // 取自 CLI 2.1.351 实机画面。
  const lines = [divider, ' Create file', ' hello.txt', '╌'.repeat(40), '  1 hi', '╌'.repeat(40), ' Do you want to create hello.txt?',
    ' ❯ 1. Yes', '   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this',
    '      session (shift+tab)', '   3. No', '', ' tab to amend · ctrl+x r to report unwanted prompt · esc to cancel']
  const named = '─'.repeat(60) + ' create-hello-txt ─'
  const data = page('permission')
  expect(view([...lines, named], data)).toMatchObject({ kind: 'permission', options: [{ value: '1' }, { value: '2' }, { value: '3' }] })
  expect(view([...lines, named, '❯ '], data)).toBeUndefined()
  expect(readTerminalPanel([...lines, named], { state: 'done', source: 'hook' })).toBeUndefined()
})

// 取自 CLI 2.1.354 实机画面：命令比屏幕高，上边框和命令开头被裁掉。
const clipped = [' │ func ownConsole() bool {', ' │         return n == 1', ' │ }', ' │ ' + '─'.repeat(20),
  ' │ rm -f $SP/{t.exe,', ' │ ed.py}; git status -sb', '╌'.repeat(60), '',
  ' │ Dangerous rm operation on possibly-empty variable path',
  ' ⚠ Claude Code will automatically block this request in 1:47, to avoid holding up an unattended', ' session', '',
  ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' ↑ 39 more lines', ' tab to amend · ctrl+x r to report unwanted prompt · esc to cancel']
const longCommand = ['cat > ed.py <<E', 'func ownConsole() bool {', '\treturn n == 1', '}', '─'.repeat(20),
  'rm -f $SP/{t.exe,ed.py}; git status -sb'].join('\n')
const longTool = { id: 'a', kind: 'tool', toolId: 'a', name: 'Bash', command: longCommand, description: '构建并检查' } as const

it('命令比屏幕高时从会话记录补回完整命令，对不上时注明未显示的行数', () => {
  const data = page('permission')
  const panel = readTerminalPanel(clipped, data.status)!
  expect(panel).toMatchObject({ kind: 'permission', hiddenLines: 39 })
  expect(panel.text).not.toContain('more lines')
  const other = { ...longTool, id: 'b', toolId: 'b', command: 'git status' }
  const full = terminalDecision(panel, data, undefined, [longTool, other])!
  expect(full.detail).toContain('构建并检查\n' + longCommand + '\n')
  expect(full.detail).toContain('Dangerous rm operation')
  expect(full.partial).toBeUndefined()
  expect(full.options.map(({ value, label }) => [value, label])).toEqual([['1', '允许本次操作'], ['2', '拒绝']])
  const done = { id: 'r', kind: 'toolResult', toolId: 'a', text: '' } as const
  for (const entries of [[], [other], [longTool, done], [longTool, { ...longTool, id: 'c', toolId: 'c' }]]) {
    const card = terminalDecision(panel, data, undefined, entries)!
    expect(card).toMatchObject({ partial: true, detail: expect.stringContaining('上方还有 39 行未显示') })
    expect(card.detail).toContain('git status -sb')
  }
})

it('裁切标记只认选项与底栏之间的一行，Hook 未上报时同样识别', () => {
  const data = page('permission')
  expect(readTerminalPanel(clipped, { state: 'working', source: 'hook' })?.hiddenLines).toBe(39)
  expect(readTerminalPanel(clipped.slice(0, -1), data.status)).toBeUndefined()
  expect(readTerminalPanel([...clipped, '⏺ 后续输出'], data.status)).toBeUndefined()
  const unmarked = clipped.filter((row) => !row.includes('more lines') && !row.includes('─'))
  expect(readTerminalPanel([' ↑ 39 more lines', ...unmarked], data.status)).toBeUndefined()
})

it('完整命令晚于面板到达时换上完整卡片，倒计时期间不再更换', async () => {
  vi.useFakeTimers()
  let seq = 7
  let left = 47
  let entries: TerminalChatReadResult['entries'] = []
  let current!: TerminalChatState
  const chat = createTerminalChat({ input: vi.fn(), screenSeq: () => seq,
    read: async () => ({ ...page('permission'), decision: { kind: 'permission', seq }, entries }) },
  () => clipped.map((row) => row.replace('1:47', `1:${left}`)), (next) => { current = next }, { termId: 'term', sessionId: 's' })
  chat.start()
  await vi.advanceTimersByTimeAsync(1500)
  expect(current.decision?.partial).toBe(true)
  entries = [longTool]
  await vi.advanceTimersByTimeAsync(3000)
  const card = current.decision!
  expect(card.detail).toContain(longCommand)
  left--
  seq++
  await vi.advanceTimersByTimeAsync(3000)
  expect(current.decision).toBe(card)
  chat.dispose()
})

it('审批选项行尾留有上一帧的单个字符时仍可在聊天里点选', () => {
  // 取自实机截图：CLI 局部重绘后，「1. Yes」右侧残留一个「-」。
  const rows = (yes: string, no: string) => [divider, ' Bash command', '  Run shell command', '╌'.repeat(195),
    ' │ cd /d/code/demo; T="C:/Temp/scratchpad"', ' │ ls -la "$T"; rm -f "$T"/{seed.sql.gz,src.tgz}; ls "$T"', '╌'.repeat(195),
    ' │ Dangerous rm operation on possibly-empty variable path: "$T"/{seed.sql.gz,src.tgz} (rewrite it as "${T:?}"/{seed.sql.gz,src.tgz} or use a literal path)',
    ' ⚠ Claude Code will automatically block this request in 1:51, to avoid holding up an unattended session',
    ' Do you want to proceed?', ' ❯ 1. ' + yes, '   2. ' + no, ' tab to amend · ctrl+x r to report unwanted prompt · esc to cancel']
  const data = page('permission')
  const clean = view(rows('Yes', 'No'), data)!
  expect(clean.options.map(({ value, label }) => [value, label])).toEqual([['1', '允许本次操作'], ['2', '拒绝']])
  for (const [yes, no] of [['Yes-', 'No'], ['Yes', 'No-'], ['Yes   s', 'No  │']] as const) {
    expect(view(rows(yes, no), data)).toEqual(clean)
  }
  // 限定语不是残留，不能简化成「允许本次操作」。
  for (const yes of ['Yes,', 'Yes, and', 'Yes to all']) expect(view(rows(yes, 'No'), data)).toBeUndefined()
  expect(view(rows('Yes-\n      for this session', 'No').flatMap((row) => row.split('\n')), data)).toBeUndefined()
})

const switchModel = (target = 'Opus 5.6', cursor = 1) => [divider, '  Switch model?', '  Your next response will be slower and use more tokens', '',
  `  This conversation is cached for the current model. Switching to ${target} means the full`, '  history gets re-read.', '',
  `${cursor === 1 ? '❯' : ' '} 1. Yes, switch to ${target}`, `${cursor === 2 ? '❯' : ' '} 2. No, go back`, '', '  enter to confirm · esc to cancel']

it('重读历史确认框逐字核对后提供确认和不切换，光标位置和折行不影响识别', () => {
  const data = idle({ kind: 'menu', seq: 7 })
  const options = [{ value: '1', label: '确认切换' }, { value: '2', label: '不切换' }]
  expect(view(switchModel(), data)).toMatchObject({ kind: 'menu', screenSeq: 7, title: '切换到模型 Opus 5.6？', options })
  expect(view(switchModel('Opus 5.6 (1M context)', 2), data)).toMatchObject({ title: '切换到模型 Opus 5.6 (1M context)？', options })
  const effort = [divider, '  Change effort level?', '  Your next response will be slower and use', '  more tokens', '  This conversation is cached for the',
    '  current effort level. Switching to', '  high means the full history', '  gets re-read.', '❯ 1. Yes, switch to high', '  2. No, go back', '  Enter to confirm · Esc to cancel']
  expect(view(effort, data)).toMatchObject({ title: '将思考强度切换为「高」？', options })
  expect(view(effort.map((row) => row.replace('high', 'auto')), data)).toBeUndefined()
  expect(view(switchModel(), idle())).toBeUndefined()
  expect(view(switchModel().map((row) => row.replace('Yes, switch', 'Yes, allow')), data)).toBeUndefined()
  expect(view(switchModel().map((row) => row.replace('1. Yes, switch to Opus 5.6', '1. Yes, switch to Haiku 5.5')), data)).toBeUndefined()
  expect(view([...switchModel(), divider, '❯ ', divider], data)).toBeUndefined()
})

it.each(['Opus 5.6', 'Opus 5.6 (1M context)'])('切换命令确认失败或名称认不出时，仍可从卡片选择 %s，并撤下无法确认的提示', async (target) => {
  vi.useFakeTimers()
  let lines = [divider, '❯ ', divider]
  let seq = 1
  let revision = 1
  let asking = false
  const show = (next: string[]) => { lines = next; seq++ }
  const input = vi.fn(async ({ action, text }: { action: string; text?: string }) => {
    if (action === 'confirmSwitch') throw new Error('rejected')
    if (action === 'command') show([divider, '❯ ' + text, divider])
    if (action === 'submit') { asking = true; show(switchModel(target)) }
    if (action === 'respond') { asking = false; show([divider, '❯ ', divider]) }
    return { revision: 'r' + ++revision }
  })
  let current!: TerminalChatState
  const chat = createTerminalChat({ input, screenSeq: () => seq, read: async () => ({ ...idle(asking ? { kind: 'menu', seq } : undefined),
    revision: 'r' + revision, commandPicker: true, modelIds: true }) }, () => lines, (next) => { current = next }, { termId: 'term', sessionId: 's' })
  chat.start()
  await vi.advanceTimersByTimeAsync(0)
  const sent = chat.send('/model opus')
  await vi.advanceTimersByTimeAsync(3000)
  expect(await sent).toBe(true)
  if (target === 'Opus 5.6') {
    expect(current.picker).toMatchObject({ kind: 'confirm', target })
    expect(current.decision).toBeUndefined()
    const picked = chat.pickCommand('confirm')
    await vi.advanceTimersByTimeAsync(3000)
    expect(await picked).toBe(false)
  }
  expect(current).toMatchObject({ error: null, picker: undefined, decision: { kind: 'menu', title: `切换到模型 ${target}？` } })
  const answered = chat.respond!(current.decision!, '1')
  await vi.advanceTimersByTimeAsync(1000)
  await answered
  expect(input).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'respond', text: '1' }))
  expect(current).toMatchObject({ blocked: false, writable: true, decision: undefined, panel: undefined, error: null })
  chat.dispose()
})
