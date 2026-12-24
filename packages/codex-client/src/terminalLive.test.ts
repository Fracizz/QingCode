import { afterEach, expect, it, vi } from 'vitest'
import type { TerminalChatReadParams, TerminalChatReadResult } from '../../protocol/src/terminalChat'
import { createTerminalChat, type TerminalChatState } from './terminalChat'
import { matchesSentPrompt, readTerminalPanel, replyFrame } from './terminalLive'

const rule = '─'.repeat(40)
const prompt = [rule, '❯ ', rule]
const user = { id: 'u', kind: 'user', text: '继续' } as const
const lines = ['❯ 继续', '', '⏺ 回复', '  ● 正文列表', '✻ Working…', ...prompt]
const binding = { termId: 'term', sessionId: 's' }
afterEach(() => vi.useRealTimers())

it('只预览与本轮用户行相符的正文，不把列表符、工具或上轮输出当成新回复', () => {
  expect(replyFrame(lines, user)).toBe('回复\n● 正文列表')
  expect(replyFrame(lines, { ...user, text: '旧问题' })).toBeUndefined()
  expect(replyFrame(['❯ 继续', '⏺ Bash(cmd)', ...prompt], user)).toBeUndefined()
  expect(replyFrame(['⏺ 视口外的旧问题', ...prompt], user)).toBeUndefined()
  expect(replyFrame(lines, { kind: 'assistant', text: '回复', id: 'a' })).toBeUndefined()
})

it('按完整图文和折行预览，不采纳缺图、缺行、正文不同或只有占位符的旧回复', () => {
  const note = '附图编号（按本条消息中图片的先后顺序）：'
  const input = { ...user, imageCount: 1, text: '[Image #3]\n[image.png]为什么\n\n' + note + '\n1. [image.png]' }
  const screen = ['❯ [Image #3] [image.png]为', '  什么', '', '  ' + note, '  1. [image.png]', '', '⏺ 回答', ...prompt]
  expect(replyFrame(screen, input)).toBe('回答')
  expect(replyFrame(screen, { ...input, text: input.text.replace('#3', '#2') })).toBeUndefined()
  expect(replyFrame(screen, { ...input, imageCount: 2 })).toBeUndefined()
  expect(replyFrame(screen, { ...input, text: input.text.replace('为什么', '是什么') })).toBeUndefined()
  expect(replyFrame(screen.filter((line) => !line.includes(note)), input)).toBeUndefined()
  expect(replyFrame(screen, { ...input, text: '[Image #3]' })).toBeUndefined()
  expect(replyFrame(['❯ 第一行', '  第二行', '⏺ 回答', ...prompt], { ...user, text: '第一行\n第二行' })).toBe('回答')
})

it('审批和问题仅由 Hook 状态及完整选择区触发，登录、历史和单项残片不展示', () => {
  const screen = ['未展示的历史', rule, 'Bash command', 'Do you want to proceed?', '❯ 1. Yes', '  2. No']
  const status = { state: 'blocked', kind: 'permission', source: 'hook' } as const
  expect(readTerminalPanel(screen, status)).toEqual({ kind: 'permission', text: screen.slice(2).join('\n') })
  expect(readTerminalPanel(screen, { ...status, kind: 'auth' })).toBeUndefined()
  expect(readTerminalPanel(screen, { ...status, source: 'output' })).toBeUndefined()
  expect(readTerminalPanel([...screen, ...prompt], status)).toBeUndefined()
  expect(readTerminalPanel(screen.slice(0, -1), status)).toBeUndefined()
  expect(readTerminalPanel([rule, 'Where?', '❯ 1. A', '  2. B', 'Enter to select · Esc to cancel'],
    { ...status, kind: 'question' })?.kind).toBe('question')
})

it('用量、上下文及压缩只读主动发起的命令，排除其他设置与消息', () => {
  const usage = ['Settings  Status  Config  Usage  Stats', 'Current session', '██ 30% used', 'Resets 2pm',
    'Current week (all models)', '██ 17% used', 'Resets Nov 8', 'Esc to cancel']
  expect(readTerminalPanel(usage)).toBeUndefined()
  expect(readTerminalPanel(usage, undefined, '/usage')?.text).toBe('Current session · 30% used · Resets 2pm\nCurrent week (all models) · 17% used · Resets Nov 8')
  expect(readTerminalPanel(['Context Usage', 'Other content', 'Messages: 20k tokens', ...prompt], undefined, '/context'))
    .toEqual({ kind: 'context', text: 'Messages: 20k tokens' })
  expect(readTerminalPanel(['✻ Compacting conversation…'], undefined, '/compact')?.kind).toBe('compact')
})

function fixture(useParsedScreen = false) {
  vi.useFakeTimers()
  let state!: TerminalChatState
  let notify!: (name: string, event: unknown) => void
  let parsed: (() => void) | undefined
  const off = vi.fn()
  const page: TerminalChatReadResult = {
    chatEvents: true, entries: [user], after: '1', revision: 'r', writable: true, status: { state: 'working', source: 'hook' },
  }
  const read = vi.fn(async (_request: TerminalChatReadParams) => ({ ...page }))
  let buffer = lines
  const chat = createTerminalChat({ read, input: vi.fn(), subscribe(cb) { notify = cb; return off },
    ...(useParsedScreen ? { subscribeScreen(cb: () => void) { parsed = cb; return () => { parsed = undefined } } } : {}) },
    () => buffer, (s) => { state = s }, binding)
  chat.start()
  return { chat, read, page, notify, off, state: () => state, show: (next: string[]) => { buffer = next }, parsed: () => parsed?.() }
}

it('已解析的回复在本地提前采样，两次核对后才显示且无需补读历史', async () => {
  const f = fixture(true)
  f.show(prompt)
  await vi.advanceTimersByTimeAsync(0)
  f.notify('term.data', binding)
  await vi.advanceTimersByTimeAsync(100)
  expect(f.state().preview).toBeUndefined()
  f.show(lines)
  f.parsed()
  await vi.advanceTimersByTimeAsync(16)
  expect(f.state().preview).toBeUndefined()
  await vi.advanceTimersByTimeAsync(50)
  expect(f.state().preview).toBe('回复\n● 正文列表')
  expect(f.read).toHaveBeenCalledTimes(1)
  f.chat.dispose()
})

it('实机 Auto 模式确认和无编号单次审批即使先于阻塞 Hook 也只读提示，不对历史或残片触发', async () => {
  const mode = [rule, "Auto mode can't check actions in this session",
    'enter to stay in auto mode · shift+tab to leave for accept edits mode and stop · esc to cancel']
  const approval = [rule, ' Tool use', ' │ Launch a new agent', '╌'.repeat(60), ' Agent(心算 43 × 19)', '╌'.repeat(60),
    " Auto mode can't check actions in this session, so this one needs your approval", ' Do you want to proceed?',
    ' ❯ No', '   Yes', ' tab to amend · esc to cancel']
  const f = fixture()
  f.page.queueTurn = 'turn'
  f.show(mode)
  await vi.advanceTimersByTimeAsync(120)
  expect(f.state()).toMatchObject({ panel: { kind: 'mode' }, working: false, blocked: true, writable: false, canQueue: false })
  expect(f.chat.enqueue?.('不要提交')).toBe(false)
  expect(await f.chat.send('不要提交')).toBe(false)
  f.show(approval)
  f.notify('term.data', binding)
  await vi.advanceTimersByTimeAsync(150)
  expect(f.state().panel?.kind).toBe('permission')
  expect(f.state().panel?.text).toContain('❯ No')
  const blocked = { source: 'hook', state: 'blocked', kind: 'permission' } as const
  expect(readTerminalPanel(approval, blocked)?.text).toContain('心算')
  expect(readTerminalPanel([...approval, ...prompt], blocked)).toBeUndefined()
  expect(readTerminalPanel(approval.slice(0, -1), blocked)).toBeUndefined()
  expect(readTerminalPanel(approval, { ...blocked, kind: 'auth' })).toBeUndefined()
  expect(readTerminalPanel(mode, { source: 'output', state: 'working' })).toBeUndefined()
  f.show(prompt)
  f.page.status = { source: 'hook', state: 'done' }
  f.notify('term.activity', binding)
  await vi.advanceTimersByTimeAsync(150)
  expect(f.state()).toMatchObject({ blocked: false, writable: true })
  expect(f.state().panel).toBeUndefined()
  f.chat.dispose()
})

it('终端本地重绘可预览单行，正式回复到达即撤下，文件事件合并且按会话过滤', async () => {
  const f = fixture()
  await vi.advanceTimersByTimeAsync(120)
  expect(f.state().preview).toBe('回复\n● 正文列表')
  f.show(['❯ 继续', '⏺ 单行新回复', ...prompt])
  for (let i = 0; i < 10; i++) f.notify('term.data', binding)
  f.notify('term.chatChanged', { ...binding, sessionId: 'other' })
  f.notify('term.chatChanged', { ...binding, termId: 'other' })
  await vi.advanceTimersByTimeAsync(220)
  expect(f.state().preview).toBe('单行新回复')
  expect(f.read).toHaveBeenCalledTimes(1)
  f.page.entries = [{ kind: 'assistant', id: 'a', text: '正式正文' }]
  f.page.after = '2'
  for (let i = 0; i < 10; i++) f.notify('term.chatChanged', binding)
  await vi.advanceTimersByTimeAsync(90)
  expect(f.read).toHaveBeenCalledTimes(2)
  expect(f.state().preview).toBeUndefined()
  expect(f.state().items.at(-1)).toMatchObject({ text: '正式正文' })
  f.chat.dispose()
  expect(f.off).toHaveBeenCalledOnce()
})

it('未变版本保留子代理，独立变更刷新卡片，隐藏期间不读取，恢复与超时兜底均补读', async () => {
  const f = fixture()
  const task = { id: 'child', toolId: 't', name: 'sub', activity: [], description: '任务', status: 'working' } as const
  f.page.entries = [{ id: 'entry', kind: 'tool', name: 'Agent', toolId: 't' }]
  f.page.subagentCursor = 'children1'
  f.page.subagents = [{ ...task, activity: [] }]
  f.page.status = { state: 'done', source: 'hook' }
  f.show(prompt)
  f.notify('term.chatChanged', binding)
  await vi.advanceTimersByTimeAsync(120)
  f.page.entries = []
  delete f.page.subagents
  f.notify('term.chatChanged', binding)
  await vi.advanceTimersByTimeAsync(120)
  expect(f.read.mock.calls.at(-1)?.[0].subagentCursor).toBe('children1')
  expect(f.state().subagents?.[0]?.id).toBe('child')
  f.page.subagentCursor = 'children2'
  f.page.subagents = [{ ...task, activity: [], status: 'completed', result: '完成' }]
  f.notify('term.chatChanged', binding)
  await vi.advanceTimersByTimeAsync(120)
  expect(f.state().items.at(-1)).toMatchObject({ kind: 'subagent', result: '完成' })
  f.chat.setVisible?.(false)
  const count = f.read.mock.calls.length
  f.notify('term.activity', binding)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(f.read).toHaveBeenCalledTimes(count)
  f.chat.setVisible?.(true)
  await vi.advanceTimersByTimeAsync(7500)
  expect(f.read).toHaveBeenCalledTimes(count + 1)
  expect(f.read.mock.calls.at(-1)?.[0].subagentCursor).toBeUndefined()
  await vi.advanceTimersByTimeAsync(600)
  expect(f.read).toHaveBeenCalledTimes(count + 2)
  f.chat.dispose()
})

it('实机星号动画和末行重排不撤掉已稳定的正文，换轮后重新采样', async () => {
  const f = fixture()
  f.show(['❯ 继续', '● 正文', '  末行', '* Sprouting… (13s · ↓ 25 tokens)', ...prompt])
  await vi.advanceTimersByTimeAsync(65)
  expect(f.state().preview).toBe('正文\n末行')
  f.show(['❯ 继续', '● 正文', '  新末行', '✶ Sprouting…', ...prompt])
  f.notify('term.data', binding)
  await vi.advanceTimersByTimeAsync(55)
  expect(f.state().preview).toBe('正文')
  await vi.advanceTimersByTimeAsync(55)
  expect(f.state().preview).toBe('正文\n新末行')
  expect(f.read).toHaveBeenCalledTimes(1)
  f.page.entries = [{ ...user, id: 'next' }]
  f.page.after = '2'
  f.notify('term.chatChanged', binding)
  await vi.advanceTimersByTimeAsync(55)
  expect(f.state().preview).toBeUndefined()
  f.chat.dispose()
})

it('临时提问只读本次命令下的回答，支持窄屏标题和跨行底栏，不展示其他问题或审批', () => {
  const status = { state: 'done', source: 'hook' } as const
  const cmd = '/btw 前文介绍了哪四个季节？请只回复四个字。'
  const output = [rule, '  /btw 上一个问题', '  /btw 前文介绍了哪四个季节？请只回…', '', '    春夏秋冬',
    '  tab to browse · c to copy · f to fork · x', '  to clear history · esc to close']
  expect(readTerminalPanel(output, status, cmd)).toEqual({ kind: 'sideQuestion', text: cmd.slice(5) + '\n\n春夏秋冬' })
  expect(readTerminalPanel(output, status, '/btw 上一个问题')).toBeUndefined()
  expect(readTerminalPanel(output, status)).toBeUndefined()
  expect(readTerminalPanel(output.slice(0, -1), status, cmd)).toBeUndefined()
  expect(readTerminalPanel(output, { state: 'blocked', source: 'hook', kind: 'permission' }, cmd)).toBeUndefined()
})

it('窄屏 Auto 模式标题、原因和底栏跨行时停止发送，残缺底栏仍不匹配', async () => {
  const mode = [rule, "  Auto mode can't check actions in this", '  session',
    '  enter to stay in auto mode · shift+tab to', '  leave for accept edits mode and stop · esc', '  to cancel']
  const f = fixture()
  f.show(mode)
  await vi.advanceTimersByTimeAsync(60)
  expect(f.state()).toMatchObject({ blocked: true, working: false, writable: false, panel: { kind: 'mode' } })
  expect(await f.chat.send('禁止自动发送')).toBe(false)
  const approval = [rule, 'Tool use', 'Agent(test)', 'this one needs', 'your approval', 'Do you want to proceed?',
    '❯ No', 'Yes', 'tab to amend · esc', 'to cancel']
  expect(readTerminalPanel(approval, f.page.status)?.kind).toBe('permission')
  expect(readTerminalPanel(mode.slice(0, -1), f.page.status)).toBeUndefined()
  expect(readTerminalPanel(approval.slice(0, -1), f.page.status)).toBeUndefined()
  f.chat.dispose()
})

// 取自 CLI 2.1.347 实机画面：运行中引导后弹出的危险删除审批。
const dangerous = [rule, ' Bash command', ' Delete two probe files', '╌'.repeat(40), ' echo hi; rm -f "$TEMP"/{a,b}.txt', '╌'.repeat(40),
  ' │ Dangerous rm operation on possibly-empty variable path',
  ' ⚠ Claude Code will automatically block this request in 1:39, to avoid holding up an unattended session',
  ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' tab to amend · ctrl+x r to report unwanted prompt · esc to cancel']

it('审批 Hook 缺失或被其他事件盖过时，以屏幕上的完整审批为准，残片、历史和其他菜单不触发', () => {
  for (const state of ['working', 'idle', 'done'] as const) {
    const status = { state, source: 'hook' } as const
    expect(readTerminalPanel(['❯ 引导消息', ...dangerous], status)).toMatchObject({ kind: 'permission', text: expect.stringContaining('rm -f') })
    expect(readTerminalPanel(dangerous.slice(0, -1), status)).toBeUndefined()
    expect(readTerminalPanel(dangerous.filter((row) => !row.includes('2. No')), status)).toBeUndefined()
    expect(readTerminalPanel(dangerous.filter((row) => !row.includes('Do you want')), status)).toBeUndefined()
    expect(readTerminalPanel([...dangerous, '⏺ 后续输出'], status)).toBeUndefined()
    expect(readTerminalPanel([...dangerous, ...prompt], status)).toBeUndefined()
    // 其他菜单不当成审批。空闲时只读显示，运行中不识别。
    expect(readTerminalPanel([rule, ' Switch model?', ' ❯ 1. Yes', '   2. No', ' enter to confirm · esc to cancel'], status)?.kind)
      .toBe(state === 'working' ? undefined : 'menu')
  }
  expect(readTerminalPanel(dangerous, { state: 'working', source: 'output' })).toBeUndefined()
})

it('状态仍为运行中时弹出审批，聊天立即提示并暂停发送，审批消失后恢复运行', async () => {
  const f = fixture(true)
  f.page.queueTurn = 'turn'
  await vi.advanceTimersByTimeAsync(0)
  expect(f.state()).toMatchObject({ working: true, blocked: false })
  f.show(dangerous)
  f.parsed()
  await vi.advanceTimersByTimeAsync(60)
  expect(f.state()).toMatchObject({ working: false, blocked: true, writable: false, canQueue: false, canSteer: false, panel: { kind: 'permission' } })
  expect(f.state().decision).toBeUndefined()
  // 目标持续上报运行中，回读不能把提示撤掉。
  await vi.advanceTimersByTimeAsync(5000)
  expect(f.read.mock.calls.length).toBeGreaterThan(1)
  expect(f.state()).toMatchObject({ blocked: true, panel: { kind: 'permission' } })
  f.show(lines)
  f.parsed()
  await vi.advanceTimersByTimeAsync(1500)
  expect(f.state()).toMatchObject({ working: true, blocked: false })
  expect(f.state().panel).toBeUndefined()
  f.chat.dispose()
})

it('退回输入框的消息按图片张数、编号和正文核对，窄屏折行不影响', () => {
  const sent = (text: string, imageCount?: number) => ({ id: 'u', kind: 'user', text, ...(imageCount ? { imageCount } : {}) }) as const
  expect(matchesSentPrompt('[Image #1]', sent('[Image #1]', 1))).toBe(true)
  expect(matchesSentPrompt('[Image #1] [Image\n  #2] 看这两张', sent('[Image #1] [Image #2] 看这两张', 2))).toBe(true)
  expect(matchesSentPrompt('继续', sent('继续'))).toBe(true)
  expect(matchesSentPrompt('[Image #2]', sent('[Image #1]', 1))).toBe(false)
  expect(matchesSentPrompt('[Image #1] [Image #2]', sent('[Image #1]', 1))).toBe(false)
  expect(matchesSentPrompt('看图', sent('看图', 1))).toBe(false)
})
