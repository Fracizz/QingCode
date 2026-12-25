import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TerminalChatReadParams, TerminalChatReadResult, TerminalChatInputParams, TerminalQueueSnapshot } from '../../protocol/src/terminalChat'
import { claudePrompt, createTerminalChat, terminalCompactAction, terminalChatItems, terminalCommandOptions, terminalForkPointAt, terminalForkPoints, terminalInputHints, terminalSubmittingId,
  type TerminalChatRpc, type TerminalChatState } from './terminalChat'
import { terminalPermissionMode } from './terminalPermissions'

const rule = '─'.repeat(50)
const lines = (value = '') => ['❯ old', rule, '❯\u00a0' + value, rule, ' ? for shortcuts']

function fixture(subscribe?: TerminalChatRpc['subscribe'], initial?: TerminalChatReadResult,
  subscribeScreen?: TerminalChatRpc['subscribeScreen'], queue?: TerminalChatRpc['queue']) {
  const page: TerminalChatReadResult = initial ?? { entries: [], after: 'end', before: 'first', writable: true, revision: '0' }
  let screen: string[] | null = lines()
  let state!: TerminalChatState
  const input = vi.fn(async (params: TerminalChatInputParams) => {
    expect(params.revision).toBe(page.revision)
    if (params.action === 'command' || params.action === 'skill') screen = lines(params.text)
    if (params.action === 'image') screen = lines('[Image #1]')
    if (params.action === 'paste') {
      // xterm 的空白行可能没有绘制续行缩进，尤其是两条排队消息之间的空行。
      const body = params.text!.length > 100 ? '[Pasted text #2 +3 lines]' : params.text!.replaceAll(/\n(?=[^\n])/gu, '\n  ')
      screen = lines((claudePrompt(screen) ?? '') + body)
    }
    if (params.action === 'submit') {
      page.submitted = params.sendId
      screen = lines()
    }
    page.revision += '1'
    return { revision: page.revision }
  })
  // 向前翻页只返回测试放进 older 的记录；快速打开后的后台补读默认读不到更早的消息。
  const older: TerminalChatReadResult['entries'] = []
  const read = vi.fn(async (params: TerminalChatReadParams) => params.before !== undefined ? { ...page, entries: older.splice(0) } : { ...page })
  const readScreen = vi.fn(() => screen)
  const chat = createTerminalChat({ input, read, subscribe, subscribeScreen, queue }, readScreen, (s) => { state = s }, { termId: 't', sessionId: 's' })
  chat.start()
  return { chat, page, older, read, input, readScreen, state: () => state, show: (next: string[] | null) => { screen = next } }
}

afterEach(() => vi.useRealTimers())

it('每轮的最终回复都可指定位置分支，最近一轮继承完整会话，旧目标只保留最近一条', () => {
  const uuid = (n: number) => `${n}0000000-0000-4000-8000-000000000000`
  const reply = (n: number) => ({ kind: 'agent' as const, id: `${uuid(n)}:block:0`, text: `回复 ${n}`, streaming: false })
  const user = (id: string) => ({ kind: 'user' as const, id, text: id })
  const state = {
    history: { hasUser: true, editable: new Set() }, loading: false, error: null, working: false, blocked: false, forkFromReply: true,
    items: [user('u1'), reply(1), { ...user('steer'), steering: 'currentTurn' }, reply(2), user('u2'), user('u3'), reply(3)],
  } as unknown as TerminalChatState
  const points = (extra: Partial<TerminalChatState> = {}) => terminalForkPoints({ ...state, ...extra }).map(({ replyId, at }) => [replyId, at])
  expect(points()).toEqual([[reply(2).id, uuid(2)], [reply(3).id, undefined]])
  // 之后还有新提问时，最近完成的回复也要指定位置，否则会带上未完成的一轮。
  const running = { working: true, items: [...state.items, user('u4'), reply(4)] }
  expect(points(running)).toEqual([[reply(2).id, uuid(2)], [reply(3).id, uuid(3)]])
  expect(points({ ...running, forkFromReply: false })).toEqual([[reply(3).id, undefined]])

  const at = (id: string) => terminalForkPointAt({ ...state, ...running }, id)
  // 引用一轮里的任意消息都从该轮的最终回复分支，没有回复的一轮取前一轮。
  expect([at('u1'), at(reply(1).id), at('u2'), at('u3'), at(reply(4).id)]).toEqual([uuid(2), uuid(2), uuid(2), uuid(3), undefined])
  expect(terminalForkPointAt({ ...state, forkFromReply: false }, 'u1')).toBeUndefined()
})

it('正在生成的回复先于会话文件显示，写入后在同一次更新里换成正式消息', async () => {
  vi.useFakeTimers()
  const user = { kind: 'user', id: 'u', text: '问题' } as const
  const earlier = { kind: 'assistant', id: 'old', text: '我先看代码。' } as const
  const page: TerminalChatReadResult = { revision: '0', writable: true, reset: true, entries: [user, earlier], after: 'end',
    status: { state: 'working', source: 'hook' }, liveReply: { id: 'm', text: '## 结论\n' } }
  const states: TerminalChatState[] = []
  const chat = createTerminalChat({ read: async () => ({ ...page }), input: vi.fn() }, () => lines(), (s) => { states.push(s) }, { termId: 't', sessionId: 's' })
  const shown = (s = states.at(-1)!) => terminalChatItems(s.items, s.submission, s.confirmedSteers, s.liveReply)
    .map((item) => [item.id, 'text' in item && item.text, 'streaming' in item && item.streaming])
  chat.start()
  await vi.advanceTimersByTimeAsync(0)
  expect(shown()).toEqual([['u', '问题', false], ['old', '我先看代码。', false], ['live-m', '## 结论\n', true]])

  // 文件先于最后一批上报更新时，不同时显示两份正文。
  states.length = 0
  page.entries = [user, earlier, { kind: 'assistant', id: 'reply', text: '## 结论\n全部正文' }]
  await vi.advanceTimersByTimeAsync(3000)
  expect(states.length).toBeGreaterThan(0)
  for (const state of states) {
    const replies = shown(state).filter(([, text]) => String(text).startsWith('## 结论'))
    expect(replies).toHaveLength(1)
  }
  expect(shown().at(-1)).toEqual(['reply', '## 结论\n全部正文', false])

  // 中断后状态不再是运行中，残留正文随即撤下。
  page.entries = [user, earlier]
  page.status = { state: 'idle', source: 'hook' }
  await vi.advanceTimersByTimeAsync(10_000)
  expect(shown().some(([id]) => id === 'live-m')).toBe(false)
  chat.dispose()
})

it('后台创建聊天时先等可见再读，切换回来沿用当前记录和增量游标', async () => {
  vi.useFakeTimers()
  const user = { kind: 'user', id: 'first', text: '已有消息' } as const
  let page: TerminalChatReadResult = { revision: '0', writable: true, entries: [user], after: 'end' }
  const read = vi.fn(async () => page)
  const render = vi.fn<(state: TerminalChatState) => void>()
  const chat = createTerminalChat({ read, input: vi.fn() }, () => lines(), render, { termId: 't', sessionId: 's' })
  chat.setVisible?.(false)
  chat.start()
  await vi.advanceTimersByTimeAsync(1500)
  expect(read).not.toHaveBeenCalled()

  chat.setVisible?.(true)
  await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledTimes(1)
  expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ loading: false, items: [expect.objectContaining(user)] }))

  chat.setVisible?.(false)
  await vi.advanceTimersByTimeAsync(1500)
  expect(read).toHaveBeenCalledTimes(1)
  page = { ...page, entries: [] }
  chat.setVisible?.(true)
  await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ after: 'end' }))
  expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ loading: false, items: [expect.objectContaining(user)] }))
  chat.dispose()
})

it('重新挂载先恢复同一终端的记录，补读失效游标时替换缓存，旧回包不会改写新记录', async () => {
  vi.useFakeTimers()
  const binding = { termId: 't', sessionId: 's' }
  const key = 'resume-history'
  const user = { kind: 'user', id: 'first', text: '已有消息' } as const
  const latestUser = { ...user, id: 'latest', text: '替换后的新记录' } as const
  const read = vi.fn<TerminalChatRpc['read']>()
  const input = vi.fn<TerminalChatRpc['input']>()
  const publish = vi.fn<(state: TerminalChatState) => void>()
  const page = { revision: '0', writable: true, entries: [user], before: 'older', after: 'end' }
  read.mockResolvedValueOnce(page)
  const first = createTerminalChat({ read, input }, () => lines(), publish, binding, key)
  first.start()
  await vi.advanceTimersByTimeAsync(0)
  first.dispose()

  let finishLate!: (page: TerminalChatReadResult) => void
  read.mockReturnValueOnce(new Promise((resolve) => { finishLate = resolve }))
  const reopening = createTerminalChat({ read, input }, () => lines(), publish, binding, key)
  reopening.start()
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
    loading: false, items: [expect.objectContaining(user)], hasEarlier: true, historyBefore: 'older', writable: false,
  }))
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ after: 'end' }))
  expect(await reopening.send('等终端确认')).toBe(false)
  expect(input).not.toHaveBeenCalled()
  reopening.dispose()

  read.mockResolvedValueOnce({ ...page, reset: true, before: undefined, after: 'new-end', entries: [latestUser] })
  const current = createTerminalChat({ read, input }, () => lines(), publish, binding, key)
  current.start()
  await vi.advanceTimersByTimeAsync(0)
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
    items: [expect.objectContaining(latestUser)], hasEarlier: false, writable: true,
  }))
  current.dispose()

  finishLate({ ...page, reset: true, entries: [] })
  await vi.advanceTimersByTimeAsync(0)
  const other = createTerminalChat({ read, input }, () => lines(), publish, binding, 'another-target')
  other.setVisible?.(false)
  other.start()
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ items: [], loading: true }))
  other.dispose()
  const restored = createTerminalChat({ read, input }, () => lines(), publish, binding, key)
  restored.setVisible?.(false)
  restored.start()
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
    items: [expect.objectContaining(latestUser)], loading: false, writable: false,
  }))
  restored.dispose()
})

it('重新挂载时沿用同一会话已识别的档位，档位版本或模型变化后以新读数为准', async () => {
  vi.useFakeTimers()
  const binding = { termId: 't', sessionId: 's' }
  const key = 'effort-remount'
  const page: TerminalChatReadResult = { revision: '0', writable: true, entries: [], after: 'end', model: 'opus', effortRevision: 1,
    status: { state: 'idle', source: 'hook' } }
  const read = vi.fn(async () => ({ ...page }))
  let screen = ['● high · /effort', rule, '❯ ', rule]
  let state!: TerminalChatState
  const open = async () => {
    const chat = createTerminalChat({ read, input: vi.fn() }, () => screen, (next) => { state = next }, binding, key)
    chat.start()
    await vi.advanceTimersByTimeAsync(0)
    return chat
  }
  ;(await open()).dispose()
  expect(state.effort).toBe('high')
  // 启动时的档位标记已被提示语占位。
  screen = ['You\'ve used 92% of your weekly limit', rule, '❯ ', rule]
  const reopened = await open()
  expect(state.effort).toBe('high')
  reopened.dispose()
  for (const patch of [{ effortRevision: 2 }, { model: 'sonnet' }]) {
    Object.assign(page, patch)
    ;(await open()).dispose()
    expect(state.effort).toBeUndefined()
  }
})

it('快速打开先显示最近一小页，空闲后在后台补读一页更早记录，缓存恢复时不再整页重读', async () => {
  vi.useFakeTimers()
  const binding = { termId: 't', sessionId: 's' }
  const key = 'quick-open'
  const recent = { kind: 'user', id: 'recent', text: '最近' } as const
  const old = { kind: 'user', id: 'old', text: '更早' } as const
  const read = vi.fn<TerminalChatRpc['read']>(async (params) => params.before === 'p1'
    ? { revision: '0', writable: true, entries: [old], before: 'p2' }
    : { revision: '0', writable: true, entries: params.after ? [] : [recent], before: 'p1', after: 'end' })
  const publish = vi.fn<(state: TerminalChatState) => void>()
  const chat = createTerminalChat({ read, input: vi.fn() }, () => lines(), publish, binding, key)
  chat.start()
  await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ quick: true }))
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ items: [expect.objectContaining(recent)], historyBefore: 'p1' }))
  await vi.advanceTimersByTimeAsync(300)
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ before: 'p1' }))
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
    items: [expect.objectContaining(old), expect.objectContaining(recent)], historyBefore: 'p2',
  }))
  // 每次整页替换只补读一次，之后的翻页由用户滚动触发。
  await vi.advanceTimersByTimeAsync(5000)
  expect(read.mock.calls.filter(([params]) => params.before !== undefined)).toHaveLength(1)
  chat.dispose()

  read.mockClear()
  const restored = createTerminalChat({ read, input: vi.fn() }, () => lines(), publish, binding, key)
  restored.start()
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ loading: false, historyBefore: 'p2' }))
  await vi.advanceTimersByTimeAsync(2000)
  expect(read.mock.calls.every(([params]) => params.after === 'end' && params.before === undefined)).toBe(true)
  restored.dispose()
})

it('隐藏时不在后台补读更早记录，回到前台后再补', async () => {
  vi.useFakeTimers()
  const { chat, read } = fixture()
  await vi.advanceTimersByTimeAsync(0)
  chat.setVisible?.(false)
  await vi.advanceTimersByTimeAsync(1000)
  expect(read.mock.calls.some(([params]) => params.before !== undefined)).toBe(false)
  chat.setVisible?.(true)
  await vi.advanceTimersByTimeAsync(400)
  expect(read.mock.calls.filter(([params]) => params.before === 'first')).toHaveLength(1)
  chat.dispose()
})

it('读取偶发失败时静默重试，连续失败才提示，恢复后撤下', async () => {
  vi.useFakeTimers()
  const { chat, read, state } = fixture()
  await vi.advanceTimersByTimeAsync(0)
  read.mockRejectedValue(new Error('断线'))
  await vi.advanceTimersByTimeAsync(1200)
  expect(state()).toMatchObject({ writable: false, error: null })
  await vi.advanceTimersByTimeAsync(3600)
  expect(state().error).toContain('读取终端聊天失败')
  chat.dispose()
})

it('仅就绪且尚未首发的新对话略过缺少转录的提示，保留不可输入和既有会话提示', async () => {
  vi.useFakeTimers()
  const { chat, page, state } = fixture(undefined, {
    entries: [], writable: true, revision: '0', status: { source: 'hook', state: 'idle' }, unavailable: true, newChat: true,
  })
  await vi.advanceTimersByTimeAsync(0)
  expect(state()).toMatchObject({ writable: true, notice: null })
  page.writable = false
  // 短暂不可输入可能只是 CLI 重绘，持续一段时间才提示。
  await vi.advanceTimersByTimeAsync(1200)
  expect(state().writable).toBe(false)
  expect(state().notice).toBeNull()
  await vi.advanceTimersByTimeAsync(3000)
  expect(state()).toMatchObject({ canAttempt: true, notice: expect.stringContaining('仍可直接发送') })
  page.writable = true
  delete page.newChat
  await vi.advanceTimersByTimeAsync(3000)
  expect(state().notice).toContain('尚未读到对话记录')
  chat.dispose()
})

describe('终端输入框暂时读不到时仍可发送', () => {
  // 手机弹出键盘后终端只剩几行，CLI 画不出输入框的下边框。
  const cropped = ['⏺ 回复', rule, '❯\u00a0']
  async function setup(first: string[] = cropped) {
    vi.useFakeTimers()
    const page: TerminalChatReadResult = { revision: '0', entries: [], after: 'end', writable: true, stashPrompt: true,
      status: { source: 'hook', state: 'done' } }
    let frame = first
    let seq = 1
    let state!: TerminalChatState
    const repaintScreen = vi.fn()
    const input = vi.fn(async (p: TerminalChatInputParams) => {
      seq++
      if (p.action === 'stashPrompt') frame = ['draft stashed', ...lines().slice(1)]
      if (p.action === 'paste') frame = lines(p.text)
      if (p.action === 'submit') {
        page.submitted = p.sendId
        frame = lines()
      }
      page.revision += '1'
      return { revision: page.revision }
    })
    const chat = createTerminalChat({ input, read: async () => ({ ...page }), screenSeq: () => seq, repaintScreen },
      () => frame, (next) => { state = next }, { termId: 't', sessionId: 's' })
    chat.start()
    await vi.advanceTimersByTimeAsync(0)
    return { chat, page, input, repaintScreen, state: () => state, show: (next: string[]) => { frame = next; seq++ },
      actions: () => input.mock.calls.map(([p]) => p.action) }
  }

  it('不锁住发送，提示后自动重绘一次，画面恢复后撤下提示', async () => {
    const f = await setup()
    expect(f.state()).toMatchObject({ writable: false, canAttempt: true, notice: null })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(f.state().notice).toContain('仍可直接发送')
    expect(f.repaintScreen).toHaveBeenCalledOnce()
    f.show(lines())
    await vi.advanceTimersByTimeAsync(4000)
    expect(f.state()).toMatchObject({ writable: true, canAttempt: false, notice: null })
    f.chat.dispose()
  })

  it('点击发送时重绘终端，读到输入框后照常发出', async () => {
    const f = await setup()
    f.repaintScreen.mockImplementation(() => { setTimeout(() => f.show(lines()), 800) })
    const sent = f.chat.send('按推荐实施')
    await vi.advanceTimersByTimeAsync(3000)
    expect(await sent).toBe(true)
    expect(f.actions()).toEqual(['paste', 'submit'])
    f.chat.dispose()
  })

  it('恢复后才看到终端草稿时先由 CLI 暂存', async () => {
    const f = await setup()
    f.repaintScreen.mockImplementation(() => f.show(lines('手写草稿')))
    const sent = f.chat.send('按推荐实施')
    await vi.advanceTimersByTimeAsync(5000)
    expect(await sent).toBe(true)
    expect(f.actions()).toEqual(['stashPrompt', 'paste', 'submit'])
    f.chat.dispose()
  })

  it('始终读不到时不写入终端，说明原因并可再次点击', async () => {
    const f = await setup()
    const sent = f.chat.send('按推荐实施')
    await vi.advanceTimersByTimeAsync(8000)
    expect(await sent).toBe(false)
    expect(f.input).not.toHaveBeenCalled()
    expect(f.state()).toMatchObject({ canAttempt: true, error: expect.stringContaining('可以再次点击发送') })
    f.show(lines())
    const again = f.chat.send('按推荐实施')
    await vi.advanceTimersByTimeAsync(1500)
    expect(await again).toBe(true)
    expect(f.state().error).toBeNull()
    f.chat.dispose()
  })

  it('目标暂不接受输入时等它释放后继续发送', async () => {
    const f = await setup(lines())
    f.page.writable = false
    await vi.advanceTimersByTimeAsync(4000)
    expect(f.state()).toMatchObject({ writable: false, canAttempt: true })
    const sent = f.chat.send('按推荐实施')
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.input).not.toHaveBeenCalled()
    f.page.writable = true
    f.page.revision = 'released'
    await vi.advanceTimersByTimeAsync(2000)
    expect(await sent).toBe(true)
    f.chat.dispose()
  })

  it('停在菜单时立即说明，不等待也不写入', async () => {
    const f = await setup([rule, ' Pick one', ' ❯ 1. A', '   2. B', ' Enter to select · Esc to cancel'])
    // 菜单被当作待处理面板时按钮由审批卡片接管，这里只核对控制器不会写入。
    const sent = f.chat.send('按推荐实施')
    await vi.advanceTimersByTimeAsync(2000)
    expect(await sent).toBe(false)
    expect(f.input).not.toHaveBeenCalled()
    expect(f.repaintScreen).not.toHaveBeenCalled()
    f.chat.dispose()
  })
})

it('CLI 启动中尚无 Hook 时显示启动中而非到终端检查，就绪后恢复输入；超过宽限仍未就绪再提示', async () => {
  vi.useFakeTimers()
  const { chat, page, state, show } = fixture(undefined, {
    entries: [], writable: false, revision: '0', status: { source: 'output', state: 'idle' },
  })
  show(null)
  await vi.advanceTimersByTimeAsync(0)
  expect(state()).toMatchObject({ starting: true, notice: null, writable: false })
  // 启动画面的输出被推断为运行中，输入框出现前不显示运行状态。
  page.status = { source: 'output', state: 'working' }
  await vi.advanceTimersByTimeAsync(1300)
  expect(state()).toMatchObject({ starting: true, working: false, writable: false })
  page.writable = true
  page.status = { source: 'hook', state: 'idle' }
  show(lines())
  await vi.advanceTimersByTimeAsync(1300)
  expect(state()).toMatchObject({ starting: false, notice: null, writable: true })
  chat.dispose()

  // 一直等不到 Hook（如信任目录确认），宽限结束后照常提示到终端处理。
  const stuck = fixture(undefined, { entries: [], writable: false, revision: '0', status: { source: 'output', state: 'idle' } })
  stuck.show(null)
  await vi.advanceTimersByTimeAsync(0)
  expect(stuck.state().starting).toBe(true)
  await vi.advanceTimersByTimeAsync(9000)
  expect(stuck.state()).toMatchObject({ starting: false })
  expect(stuck.state().notice).toContain('请到终端检查')
  stuck.chat.dispose()
})

it('新聊天停在目录信任菜单时立即结束启动等待，提示到终端选择', async () => {
  vi.useFakeTimers()
  const { chat, state, show } = fixture(undefined, {
    entries: [], writable: false, revision: '0', status: { source: 'output', state: 'idle' }, newChat: true,
  })
  show([' Quick safety check: Is this a project you created or one you trust?', '', ' ❯ No, exit', '   Yes, I trust this folder',
    '', ' Enter to confirm · Esc to cancel'])
  await vi.advanceTimersByTimeAsync(0)
  expect(state()).toMatchObject({ starting: false, writable: false })
  expect(state().notice).toContain('是否信任此目录')
  chat.dispose()
})

it('新聊天先收到启动 Hook 时继续等待，PTY 画出输入框后立即确认就绪', async () => {
  vi.useFakeTimers()
  let parsed: (() => void) | undefined
  const { chat, read, state, show } = fixture(undefined, {
    entries: [], writable: true, revision: '0', status: { source: 'hook', state: 'idle' }, unavailable: true, newChat: true,
  }, (listener) => { parsed = listener; return () => { parsed = undefined } })
  show(null)
  await vi.advanceTimersByTimeAsync(0)
  expect(state()).toMatchObject({ starting: true, writable: false, notice: null })
  expect(read).toHaveBeenCalledOnce()
  parsed?.()
  await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledOnce()

  show(lines())
  parsed?.()
  parsed?.()
  await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledTimes(2)
  expect(state()).toMatchObject({ starting: false, writable: true, notice: null })
  chat.dispose()
})

it.each(['新聊天', '分支'])('%s 的会话确认先于输入框画出时，据已有读数立即开放输入，不等补读返回', async (kind) => {
  vi.useFakeTimers()
  let parsed: (() => void) | undefined
  const { chat, read, page, state, show } = fixture(undefined, {
    entries: kind === '分支' ? [{ id: 'old', kind: 'user', text: '来源历史' }] : [], after: 'end',
    writable: false, revision: '0', status: { source: 'output', state: 'idle' }, ...(kind === '新聊天' ? { newChat: true } : {}),
  }, (listener) => { parsed = listener; return () => { parsed = undefined } })
  show(null)
  await vi.advanceTimersByTimeAsync(0)
  expect(state()).toMatchObject({ starting: true, writable: false })
  expect(state().items).toHaveLength(kind === '分支' ? 1 : 0)

  // 输入框先画出而会话尚未确认：只补读一次，不随每帧重读。
  show(lines())
  for (let i = 0; i < 5; i++) { parsed?.(); await vi.advanceTimersByTimeAsync(1) }
  expect(read).toHaveBeenCalledTimes(2)
  expect(state().writable).toBe(false)

  show(null)
  page.entries = []
  page.writable = true
  page.status = { source: 'hook', state: 'idle' }
  await vi.advanceTimersByTimeAsync(1300)
  expect(state().writable).toBe(false)
  read.mockReturnValue(new Promise(() => {}))
  show(lines())
  parsed?.()
  expect(state()).toMatchObject({ starting: false, writable: true, notice: null })
  chat.dispose()
})

it('空增量和翻旧页保留上下文读数，压缩和重置清除读数', async () => {
  vi.useFakeTimers()
  const { chat, page, state } = fixture()
  await vi.advanceTimersByTimeAsync(0)
  expect(state().tokenUsage).toBeUndefined()
  const reading = { estimated: true, modelContextWindow: 200_000,
    last: { totalTokens: 8000, inputTokens: 7000, outputTokens: 1000, cachedInputTokens: 0, cacheWriteInputTokens: 0 } } as const
  page.tokenUsage = reading
  await vi.advanceTimersByTimeAsync(3000)
  expect(state().tokenUsage).toEqual(reading)
  page.tokenUsage = null
  await chat.earlier()
  expect(state().tokenUsage).toEqual(reading)
  delete page.tokenUsage
  await vi.advanceTimersByTimeAsync(3000)
  expect(state().tokenUsage).toEqual(reading)
  // 状态栏读数可能晚于回复到达，空增量也要更新窗口。
  page.contextLimits = { modelContextWindow: 1_000_000, autoCompactWindow: 400_000 }
  await vi.advanceTimersByTimeAsync(3000)
  expect(state().tokenUsage).toEqual({ ...reading, ...page.contextLimits })
  delete page.contextLimits
  page.tokenUsage = null
  await vi.advanceTimersByTimeAsync(3000)
  expect(state().tokenUsage).toBeNull()
  page.tokenUsage = reading
  await vi.advanceTimersByTimeAsync(3000)
  delete page.tokenUsage
  page.reset = true
  await vi.advanceTimersByTimeAsync(3000)
  expect(state().tokenUsage).toBeUndefined()
  chat.dispose()
})

it('终端按需刷新技能，提交前再检查一次，禁止未知命令、贴图、认证及旧目标不支持的多行参数', async () => {
  vi.useFakeTimers()
  const { chat, page, input, state, read } = fixture()
  await vi.advanceTimersByTimeAsync(0)
  page.status = { source: 'hook', state: 'idle' }
  page.skills = [{ name: 'qn-package', description: '打包', scope: 'repo' }, { name: 'login', description: '', scope: 'user' }]
  expect(await chat.send('/qn-package')).toBe(false)
  await chat.loadSkills?.()
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ includeSkills: true }))
  expect(state().skills).toEqual(page.skills)
  for (const value of ['/unknown', '/login', '/qn-package\n/unknown', '/qn-package /login', '/qn-package a\nb']) {
    expect(await chat.send(value)).toBe(false)
  }
  expect(await chat.send('/qn-package', ['/tmp/a.png'])).toBe(false)
  expect(input).not.toHaveBeenCalled()
  const result = chat.send(' /qn-package all ')
  await vi.advanceTimersByTimeAsync(300)
  expect(await result).toBe(true)
  expect(input.mock.calls.map(([params]) => [params.action, params.text])).toEqual([
    ['skill', '/qn-package all'], ['submit', undefined],
  ])
  page.skills = []
  expect(await chat.send('/qn-package')).toBe(false)
  expect(state().skills).toEqual([])
  expect(input).toHaveBeenCalledTimes(2)
  chat.dispose()
})

it('技能列表读取失败后随下一次轮询补上，读取途中再次请求会重新读取', async () => {
  vi.useFakeTimers()
  const { chat, page, read, state } = fixture()
  await vi.advanceTimersByTimeAsync(0)
  page.skills = [{ name: 'agent-cli-x', description: '', scope: 'user' }]
  read.mockRejectedValueOnce(new Error('timeout'))
  expect(await chat.loadSkills?.()).toBeUndefined()
  expect(state().skillsLoading).toBe(false)
  await vi.advanceTimersByTimeAsync(5000)
  expect(state().skills).toEqual(page.skills)
  const requests = () => read.mock.calls.filter(([params]) => params.includeSkills).length
  const before = requests()
  await vi.advanceTimersByTimeAsync(5000)
  expect(requests()).toBe(before)
  // 工作目录在读取途中变化时，第一份列表可能属于旧目录。
  const first = chat.loadSkills?.()
  const second = chat.loadSkills?.()
  await Promise.all([first, second])
  expect(requests()).toBe(before + 2)
  chat.dispose()
})

it('以路径开头的正文按普通消息发送，旧目标仍拦下', async () => {
  vi.useFakeTimers()
  const { chat, page, input, state } = fixture()
  const text = '/server-mgmt/ccusage 新增重启 但是是通过252.29重启'
  await vi.advanceTimersByTimeAsync(0)
  expect(await chat.send(text)).toBe(false)
  expect(state().error).toBe('请在终端中输入命令。')
  expect(input).not.toHaveBeenCalled()
  page.pathMessages = true
  await vi.advanceTimersByTimeAsync(3000)
  const result = chat.send(text)
  await vi.advanceTimersByTimeAsync(5500)
  expect(await result).toBe(true)
  expect(input.mock.calls.map(([params]) => [params.action, params.text])).toEqual([['paste', text], ['submit', undefined]])
  chat.dispose()
})

describe('Claude 终端技能发送', () => {
  const text = '/commit-push all，更新到 prod test环境'
  async function setup() {
    vi.useFakeTimers()
    const harness = fixture()
    await vi.advanceTimersByTimeAsync(0)
    harness.page.status = { source: 'hook', state: 'idle' }
    harness.page.skills = [{ name: 'commit-push', description: '', scope: 'user' }]
    await harness.chat.loadSkills?.()
    return harness
  }

  it('立即显示待发送气泡，回显后重绘也只按一次回车，转录回显后换成真实记录', async () => {
    const { chat, page, input, state, show } = await setup()
    const result = chat.send(text)
    await vi.advanceTimersByTimeAsync(0)
    expect(state().submission?.item).toMatchObject({ text, pending: true })
    expect(terminalSubmittingId(state())).toBe(state().submission?.item.id)
    await vi.advanceTimersByTimeAsync(120)
    // 回显后 CLI 重绘输入框，暂时为空。
    show(lines())
    await vi.advanceTimersByTimeAsync(300)
    expect(input.mock.calls.map(([params]) => params.action)).toEqual(['skill'])
    show(lines(text))
    await vi.advanceTimersByTimeAsync(300)
    expect(await result).toBe(true)
    expect(input.mock.calls.map(([params]) => params.action)).toEqual(['skill', 'submit'])
    expect(state().submission?.item).toMatchObject({ text, pending: false })
    expect(state().error).toBeNull()
    page.entries = [{ kind: 'user', id: 'skill-row', text }]
    page.after = 'next'
    await vi.advanceTimersByTimeAsync(1300)
    expect(state().submission).toBeUndefined()
    expect(terminalChatItems(state().items, state().submission).filter((item) => item.kind === 'user'))
      .toEqual([expect.objectContaining({ id: 'skill-row' })])
    chat.dispose()
  })

  it.each([
    ['逐行回显', '/commit-push 报错 5/5\nstream disconnected  分析', '/commit-push 报错 5/5\n  stream disconnected  分析', true],
    ['参数折叠', '/commit-push\n甲\n乙\n丙\n丁', '/commit-push [Pasted text #1 +3 lines]', true],
    ['整条折叠', '/commit-push 甲\n乙\n丙\n丁', '[Pasted text #1 +3 lines]', false],
  ])('技能带多行参数：%s', async (_name, body, echo, sent) => {
    const { chat, page, input, state, show } = await setup()
    page.skills = [{ name: 'commit-push', description: '', scope: 'user', multilineArgs: true }]
    await chat.loadSkills?.()
    const result = chat.send(body)
    await vi.advanceTimersByTimeAsync(20)
    show(lines(echo))
    await vi.advanceTimersByTimeAsync(sent ? 600 : 12_000)
    expect(await result).toBe(sent)
    const normalized = body.replace(/^(\S+)\s+/u, '$1 ')
    expect(input.mock.calls.map(([params]) => [params.action, params.text]))
      .toEqual([['skill', normalized], ...(sent ? [['submit', undefined]] : [])])
    if (sent) {
      page.entries = [{ kind: 'user', id: 'skill-row', text: normalized }]
      page.after = 'next'
      await vi.advanceTimersByTimeAsync(1300)
      expect(state().submission).toBeUndefined()
    }
    chat.dispose()
  })

  it('回显一直不完整时不按回车，保留失败气泡，完整回显后重新发送只补按回车', async () => {
    const { chat, input, state, show } = await setup()
    const result = chat.send(text)
    await vi.advanceTimersByTimeAsync(120)
    show(lines('/commit-push all'))
    await vi.advanceTimersByTimeAsync(3500)
    expect(await result).toBe(false)
    expect(input.mock.calls.map(([params]) => params.action)).toEqual(['skill'])
    expect(state().submission?.item).toMatchObject({ text, sendError: 'failed' })
    show(lines(text))
    await vi.advanceTimersByTimeAsync(1300)
    expect(state().canRetry).toBe(true)
    expect(await chat.retry?.(state().submission!.item.id)).toBe(true)
    expect(input.mock.calls.map(([params]) => params.action)).toEqual(['skill', 'submit'])
    expect(new Set(input.mock.calls.map(([params]) => params.sendId)).size).toBe(1)
    expect(state().submission?.item).toMatchObject({ text, pending: false, sendError: undefined })
    chat.dispose()
  })
})

describe('Claude 终端手写草稿和聊天分别发送', () => {
  it.each(['正常', '暂存后技能失效'])('终端留有草稿时可发送技能，暂存后按新输入版本重新核对：%s', async (scenario) => {
    vi.useFakeTimers()
    const text = '/commit-push all    打包'
    const skills = [{ name: 'commit-push', description: '', scope: 'user' as const }]
    const page: TerminalChatReadResult = { revision: 'initial', entries: [], writable: true, stashPrompt: true,
      status: { state: 'done', source: 'hook' } }
    const stashed = (value = '') => ['● high · /effort · draft stashed', ...lines(value).slice(1)]
    let frame = lines('终端草稿')
    let seq = 8
    let bound: string | undefined
    let state!: TerminalChatState
    const input = vi.fn(async (p: TerminalChatInputParams) => {
      expect(p.revision).toBe(page.revision)
      if (p.action === 'stashPrompt') { frame = stashed(); seq++ }
      if (p.action === 'skill') {
        expect(bound).toBe(page.revision)
        frame = stashed(p.text)
      }
      if (p.action === 'submit') frame = lines('终端草稿')
      page.revision += '1'
      return { revision: page.revision }
    })
    const read = async (p: TerminalChatReadParams) => {
      if (!p.includeSkills) return { ...page }
      bound = page.revision
      return { ...page, skills: scenario === '正常' || page.revision === 'initial' ? skills : [] }
    }
    const chat = createTerminalChat({ input, read, screenSeq: () => seq }, () => frame, next => { state = next }, { termId: 't', sessionId: 's' })
    chat.start()
    await vi.advanceTimersByTimeAsync(0)
    await chat.loadSkills?.()
    expect(state).toMatchObject({ writable: false, canStashPrompt: true })
    const sent = chat.send(text)
    await vi.advanceTimersByTimeAsync(4100)
    expect(await sent).toBe(scenario === '正常')
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(scenario === '正常' ? ['stashPrompt', 'skill', 'submit'] : ['stashPrompt'])
    expect(claudePrompt(frame)).toBe(scenario === '正常' ? '终端草稿' : '')
    chat.dispose()
  })
  it('终端留有草稿时可直接压缩，命令执行后恢复草稿，其他命令仍不可用', async () => {
    vi.useFakeTimers()
    const page: TerminalChatReadResult = { revision: 'initial', entries: [], writable: true, stashPrompt: true,
      status: { state: 'done', source: 'hook' } }
    const stashed = (value = '') => ['● high · /effort · draft stashed', ...lines(value).slice(1)]
    let frame = lines('终端草稿')
    let seq = 8
    let state!: TerminalChatState
    const input = vi.fn(async (p: TerminalChatInputParams) => {
      expect(p.revision).toBe(page.revision)
      if (p.action === 'stashPrompt') { frame = stashed(); seq++ }
      if (p.action === 'command') frame = stashed(p.text)
      if (p.action === 'submit') frame = lines('终端草稿')
      page.revision += '1'
      return { revision: page.revision }
    })
    const chat = createTerminalChat({ input, read: async () => ({ ...page }), screenSeq: () => seq }, () => frame,
      next => { state = next }, { termId: 't', sessionId: 's' })
    chat.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(state).toMatchObject({ writable: false, canStashPrompt: true })
    expect(terminalCompactAction(state, true)).toEqual({ willQueue: false, blocked: null })
    expect(terminalCompactAction(state, false).blocked).toBeTruthy()
    // 输入框里是未发出的粘贴时只能继续原文，不能改发压缩。
    expect(terminalCompactAction({ ...state, resumeText: '未发出' }, true).blocked).toBeTruthy()
    expect(await chat.send('/context')).toBe(false)
    expect(input).not.toHaveBeenCalled()
    const sent = chat.send('/compact')
    await vi.advanceTimersByTimeAsync(4100)
    expect(await sent).toBe(true)
    expect(input.mock.calls.map(([p]) => [p.action, p.text])).toEqual([
      ['stashPrompt', undefined], ['command', '/compact'], ['submit', undefined]])
    expect(claudePrompt(frame)).toBe('终端草稿')
    chat.dispose()
  })
  it.each(['正常', '刚输入', '同文', '旧服务', '已暂存', '无回显', '过期画面', '接管', '审批', '另一端粘贴中'])('只提交聊天正文：%s', async (scenario) => {
    vi.useFakeTimers()
    const page: TerminalChatReadResult = { revision: 'initial', entries: [], writable: scenario !== '另一端粘贴中',
      stashPrompt: scenario === '旧服务' ? undefined : true, status: { state: 'done', source: 'hook' } }
    const terminal = '终端草稿'
    const message = scenario === '同文' ? terminal : '聊天消息'
    const stashed = (text = '') => ['● high · /effort · draft stashed', ...lines(text).slice(1)]
    let frame = scenario === '已暂存' ? stashed(terminal) : lines(scenario === '刚输入' ? '' : terminal)
    let seq = 8
    let state!: TerminalChatState
    const input = vi.fn(async (p: TerminalChatInputParams) => {
      expect(p.revision).toBe(page.revision)
      if (p.action === 'stashPrompt') {
        expect(p.screenSeq).toBe(seq)
        expect(p.text).toBeUndefined()
        frame = scenario === '无回显' ? lines() : stashed()
        if (scenario !== '过期画面') seq++
        if (scenario === '审批') page.status = { source: 'hook', state: 'blocked' }
      }
      if (p.action === 'paste') frame = stashed(p.text)
      if (p.action === 'submit') {
        page.submitted = p.sendId
        frame = lines(terminal)
      }
      page.revision += '1'
      return { revision: scenario === '接管' ? 'lost' : page.revision }
    })
    const chat = createTerminalChat({ input, read: async () => ({ ...page }), screenSeq: () => seq },
      () => frame, next => { state = next }, { termId: 't', sessionId: 's' })
    chat.start()
    await vi.advanceTimersByTimeAsync(0)
    if (scenario === '刚输入') {
      frame = lines(terminal)
      page.revision = 'manual'
    } else {
      expect(state.writable).toBe(false)
      if (scenario === '正常') expect(state).toMatchObject({ canStashPrompt: true, notice: null })
      const command = chat.send('/model opus')
      if (scenario === '另一端粘贴中') await vi.advanceTimersByTimeAsync(20_000)
      expect(await command).toBe(false)
      expect(await chat.setPermissionMode?.('plan')).toBe(false)
    }
    const sent = chat.send(message)
    // 另一端粘贴中会先等目标释放，超时才说明没有发出。
    await vi.advanceTimersByTimeAsync(scenario === '另一端粘贴中' ? 20_000 : 4100)
    const success = ['正常', '刚输入', '同文'].includes(scenario)
    expect(await sent).toBe(success)
    const actions = input.mock.calls.map(([p]) => p.action)
    if (success) {
      expect(actions).toEqual(['stashPrompt', 'paste', 'submit'])
      expect(input.mock.calls[1]![0].text).toBe(message)
      expect(claudePrompt(frame)).toBe(terminal)
    } else if (['旧服务', '已暂存', '另一端粘贴中'].includes(scenario)) expect(actions).toEqual([])
    else expect(actions).toEqual(['stashPrompt'])
    chat.dispose()
  })
})

describe('Claude 终端投递核对', () => {
  const user = { kind: 'user', id: 'new', text: '继续' } as const
  async function setup() {
    vi.useFakeTimers()
    const f = fixture()
    f.page.deliveryCheck = true
    await vi.advanceTimersByTimeAsync(0)
    return f
  }
  it('网络往返抖动时等待迟到的转录，期间不重复提交', async () => {
    const { chat, page, read, input, state } = await setup()
    const original = read.getMockImplementation()!
    const write = input.getMockImplementation()!
    const delays = [439, 961, 418, 661, 477, 404, 1046, 488, 782, 437]
    let n = 0
    const network = () => new Promise<void>(resolve => setTimeout(resolve, delays[n++ % delays.length]))
    read.mockImplementation(async params => {
      await network()
      return original(params)
    })
    input.mockImplementation(async params => {
      const result = await write(params)
      await network()
      return result
    })
    const sent = chat.send(user.text)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(state()).toMatchObject({ sending: true, delivery: 'submitted' })
    expect(await chat.send(user.text)).toBe(false)
    page.entries = [user]
    page.after = 'new'
    await vi.advanceTimersByTimeAsync(3000)
    expect(await sent).toBe(true)
    expect(state()).toMatchObject({ sending: false, delivery: 'verified', submission: undefined })
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    chat.dispose()
  })

  it('回车明确被拒时不等待已经卡住的补读，也不标为可能已送达', async () => {
    const { chat, input, read, state } = await setup()
    const write = input.getMockImplementation()!
    input.mockImplementation(async params => {
      if (params.action !== 'submit') return write(params)
      read.mockImplementationOnce(() => new Promise(() => {}))
      await new Promise(resolve => setTimeout(resolve, 2500))
      throw Object.assign(new Error('回车未写入'), { code: 'term_input_rejected' })
    })
    const sent = chat.send(user.text)
    await vi.advanceTimersByTimeAsync(3000)
    expect(state()).toMatchObject({ sending: false, submission: { item: { sendError: 'failed' } } })
    expect(await sent).toBe(false)
    chat.dispose()
  })

  it('粘贴响应未返回时放弃等待，迟到的写入结果不能触发回车', async () => {
    const { chat, input, state } = await setup()
    const write = input.getMockImplementation()!
    input.mockImplementationOnce(async params => {
      const result = await write(params)
      await new Promise(resolve => setTimeout(resolve, 35_000))
      return result
    })
    const sent = chat.send(user.text)
    await vi.advanceTimersByTimeAsync(16_000)
    expect(state()).toMatchObject({ sending: false, submission: { item: { sendError: 'failed' } } })
    expect(await sent).toBe(false)
    await vi.advanceTimersByTimeAsync(25_000)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste'])
    chat.dispose()
  })

  it('回车响应卡住时仍能凭本次 Hook 和转录完成，迟到的网络错误不再触发写入', async () => {
    const { chat, page, input, state } = await setup()
    const write = input.getMockImplementation()!
    let reject!: (error: Error) => void
    const response = new Promise<{ revision: string }>((_, fail) => { reject = fail })
    input.mockImplementation(async params => {
      const result = await write(params)
      if (params.action !== 'submit') return result
      page.entries = [user]
      page.after = 'new'
      return response
    })
    const confirmed = vi.fn()
    const sent = chat.send(user.text, [], confirmed)
    await vi.advanceTimersByTimeAsync(4000)
    expect(state()).toMatchObject({ sending: false, delivery: 'verified', submission: undefined })
    expect(await sent).toBe(true)
    reject(Object.assign(new Error('响应丢失'), { code: 'timeout' }))
    await vi.advanceTimersByTimeAsync(2000)
    expect(confirmed).not.toHaveBeenCalled()
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    chat.dispose()
  })

  it.each(['高延迟', '回读无响应'])('%s时核对有实际时限，迟到的转录只清一次原稿', async (scenario) => {
    const { chat, page, read, input, state } = await setup()
    const confirmed = vi.fn()
    const sent = chat.send(user.text, [], confirmed)
    await vi.advanceTimersByTimeAsync(500)
    expect(state().delivery).toBe('submitted')
    let release!: () => void
    const stalled = new Promise<void>(resolve => { release = resolve })
    const original = read.getMockImplementation()!
    let n = 0
    read.mockImplementation(async params => {
      // 现场普通 ping 在 399–1046 ms 间波动。
      if (scenario === '回读无响应') await stalled
      else await new Promise(resolve => setTimeout(resolve, [399, 1046, 503][n++ % 3]))
      return original(params)
    })
    await vi.advanceTimersByTimeAsync(29_000)
    expect(state().sending).toBe(true)
    await vi.advanceTimersByTimeAsync(1500)
    expect(state()).toMatchObject({ sending: false, delivery: 'unknown', submission: { item: { sendError: 'unconfirmed' } } })
    expect(await sent).toBe(false)
    expect(confirmed).not.toHaveBeenCalled()
    page.entries = [user]
    page.after = 'new'
    release()
    await vi.advanceTimersByTimeAsync(4000)
    expect(confirmed).toHaveBeenCalledOnce()
    expect(state()).toMatchObject({ error: null, submission: undefined })
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    chat.dispose()
  })

  it('粘贴保留原文，CLI 从回显和转录去掉零宽空格后仍能确认同一条消息', async () => {
    const { chat, page, input, show, state } = await setup()
    const original = '> /branch\u200b 没有参数。\n按推荐实施'
    const result = chat.send(original)
    await vi.advanceTimersByTimeAsync(10)
    show(lines('> /branch 没有参数。\n  按推荐实施'))
    await vi.advanceTimersByTimeAsync(200)
    page.after = 'new'
    page.entries = [{ ...user, text: original.replace('\u200b', '') }]
    await vi.advanceTimersByTimeAsync(300)
    expect(await result).toBe(true)
    expect(input.mock.calls[0]![0].text).toBe(original)
    expect(state().delivery).toBe('verified')
    expect(state().submission).toBeUndefined()
    chat.dispose()
  })

  it.each([
    ['行尾制表符', 'django 和 nempanel\n已运行 2 天\t\n2026-12-13 13:45:22\t\n  --insecure', 'django 和 nempanel\n已运行 2 天    \n2026-12-13 13:45:22    \n  --insecure'],
    ['不可见字符', '\ufeff从网页\u2060复制\u200e的文字', '从网页复制的文字'],
  ])('CLI 粘贴时改写%s，仍确认为同一条消息，不重复显示', async (_name, original, recorded) => {
    const { chat, page, state, show } = await setup()
    const result = chat.send(original)
    await vi.advanceTimersByTimeAsync(10)
    show(lines(recorded.replaceAll('\n', '\n  ')))
    await vi.advanceTimersByTimeAsync(200)
    page.entries = [{ ...user, text: recorded }]
    page.after = 'new'
    await vi.advanceTimersByTimeAsync(300)
    page.entries = []
    expect(await result).toBe(true)
    expect(state()).toMatchObject({ delivery: 'verified', error: null, submission: undefined })
    chat.dispose()
  })

  it('核对失效后转录出现唯一的同文新记录时撤下本地气泡，不重复显示，也不据此确认发送', async () => {
    const { chat, page, state } = await setup()
    page.entries = [{ ...user, id: 'old' }]
    page.after = 'old'
    await vi.advanceTimersByTimeAsync(1300)
    page.entries = []
    const clear = vi.fn()
    const result = chat.send(user.text, [], clear)
    await vi.advanceTimersByTimeAsync(200)
    // 回执被其他事件冲掉（如终端刚续接），核对失效。
    page.submitted = 'other'
    await vi.advanceTimersByTimeAsync(4000)
    expect(await result).toBe(false)
    expect(state().submission?.item).toMatchObject({ text: user.text, sendError: 'unconfirmed' })
    const error = state().error
    expect(error).toBeTruthy()
    page.entries = [user]
    page.after = 'new'
    await vi.advanceTimersByTimeAsync(1300)
    page.entries = []
    expect(state().submission).toBeUndefined()
    expect(terminalChatItems(state().items, state().submission).map(({ id }) => id)).toEqual(['old', 'new'])
    expect(state().error).toBe(error)
    expect(clear).not.toHaveBeenCalled()
    chat.dispose()
  })

  it('未确认的消息之后用户在终端另起提问时撤下旧提示，气泡留在原位置', async () => {
    const { chat, page, state } = await setup()
    page.entries = [{ ...user, id: 'old' }, { kind: 'assistant', id: 'reply', text: '好的' }]
    page.after = 'old'
    await vi.advanceTimersByTimeAsync(1300)
    page.entries = []
    const result = chat.send('聊天里发的')
    await vi.advanceTimersByTimeAsync(200)
    page.submitted = 'other'
    await vi.advanceTimersByTimeAsync(4000)
    expect(await result).toBe(false)
    expect(state().error).toBeTruthy()
    const bubble = state().submission!.item.id

    // 引导和翻旧页读到的提问不算另起提问。
    page.entries = [{ kind: 'user', id: 'steer', text: '补充', steering: 'currentTurn' }]
    page.after = 'steer'
    await vi.advanceTimersByTimeAsync(1300)
    page.entries = []
    expect(state().error).toBeTruthy()

    page.entries = [{ kind: 'user', id: 'typed', text: '终端里另问的', promptSource: 'typed' }, { kind: 'assistant', id: 'answer', text: '答复' }]
    page.after = 'typed'
    await vi.advanceTimersByTimeAsync(1300)
    page.entries = []
    expect(state()).toMatchObject({ error: null, submission: { item: { sendError: 'unconfirmed' } } })
    expect(terminalChatItems(state().items, state().submission).map(({ id }) => id))
      .toEqual(['old', 'reply', 'steer', bubble, 'typed', 'answer'])
    chat.dispose()
  })

  it('切到终端处理期间聊天不回读，回来后按新提问撤下旧提示', async () => {
    const { chat, page, state } = await setup()
    const result = chat.send('聊天里发的')
    await vi.advanceTimersByTimeAsync(200)
    page.submitted = 'other'
    await vi.advanceTimersByTimeAsync(4000)
    expect(await result).toBe(false)
    chat.setVisible?.(false)
    page.revision = 'terminal'
    page.entries = [{ kind: 'user', id: 'typed', text: '终端里另问的', promptSource: 'typed' }]
    page.after = 'typed'
    await vi.advanceTimersByTimeAsync(3000)
    chat.setVisible?.(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(state().error).toBeNull()
    chat.dispose()
  })

  it('粘贴未能核对后，用户在终端清空输入框即撤下提示，失败气泡仍可重发', async () => {
    const { chat, page, state, show, input } = await setup()
    page.status = { source: 'hook', state: 'idle' }
    const result = chat.send('第一条')
    await vi.advanceTimersByTimeAsync(0)
    show(lines('别的内容'))
    await vi.advanceTimersByTimeAsync(8000)
    expect(await result).toBe(false)
    expect(state().error).toContain('请检查终端输入框')
    expect(input.mock.calls.map(([params]) => params.action)).toEqual(['paste'])
    // 输入版本没变，说明没有人处理过，画面短暂为空不撤下提示。
    show(lines())
    await vi.advanceTimersByTimeAsync(1300)
    expect(state().error).toContain('请检查终端输入框')
    page.revision = 'terminal'
    await vi.advanceTimersByTimeAsync(1300)
    expect(state()).toMatchObject({ error: null, canRetry: true, submission: { item: { sendError: 'failed' } } })
    chat.dispose()
  })

  it('停止未能确认时，CLI 在终端停下后撤下提示', async () => {
    const { chat, page, state, input } = await setup()
    page.status = { source: 'hook', state: 'working' }
    await vi.advanceTimersByTimeAsync(1300)
    input.mockRejectedValueOnce(new Error('rejected'))
    await chat.stop()
    await vi.advanceTimersByTimeAsync(0)
    expect(state().error).toContain('无法确认停止')
    page.status = { source: 'hook', state: 'idle' }
    await vi.advanceTimersByTimeAsync(1300)
    expect(state().error).toBeNull()
    chat.dispose()
  })

  it('核对失效后只有旧的同文记录或多条同文新记录时，保留未确认气泡', async () => {
    const { chat, page, state } = await setup()
    page.entries = [{ ...user, id: 'old' }]
    page.after = 'old'
    await vi.advanceTimersByTimeAsync(1300)
    page.entries = []
    const result = chat.send(user.text)
    await vi.advanceTimersByTimeAsync(200)
    page.submitted = 'other'
    await vi.advanceTimersByTimeAsync(4000)
    expect(await result).toBe(false)
    page.after = 'same-old'
    await vi.advanceTimersByTimeAsync(1300)
    expect(state().submission?.item).toMatchObject({ sendError: 'unconfirmed' })
    page.entries = [{ ...user, id: 'a' }, { ...user, id: 'b' }]
    page.after = 'two'
    await vi.advanceTimersByTimeAsync(1300)
    page.entries = []
    expect(state().submission?.item).toMatchObject({ sendError: 'unconfirmed' })
    chat.dispose()
  })

  it('未确认的发送被停止等新操作接替后，迟到的转录回执仍清除原稿并撤下气泡', async () => {
    const { chat, page, input, state } = await setup()
    const clear = vi.fn()
    const result = chat.send(user.text, [], clear)
    await vi.advanceTimersByTimeAsync(31_000)
    expect(await result).toBe(false)
    expect(state().submission?.item).toMatchObject({ sendError: 'unconfirmed' })
    page.status = { state: 'working', source: 'hook' }
    await vi.advanceTimersByTimeAsync(1300)
    expect(state()).toMatchObject({ working: true, writable: true })
    const stopping = chat.stop()
    await vi.advanceTimersByTimeAsync(2000)
    await stopping
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit', 'stop'])
    page.entries = [user]
    page.after = 'new'
    await vi.advanceTimersByTimeAsync(1300)
    page.entries = []
    expect(clear).toHaveBeenCalledOnce()
    expect(state().submission).toBeUndefined()
    chat.dispose()
  })

  it.each(['转录核对', '仅 Hook 确认'])('回车写出后切走对话，卸载后继续对账并清除原稿（%s）', async (scenario) => {
    const { chat, page, read, input } = await setup()
    if (scenario === '仅 Hook 确认') page.deliveryCheck = undefined
    const submit = input.getMockImplementation()!
    // 提交 Hook 和转录都晚于切走对话。
    input.mockImplementation(async (params) => {
      const result = await submit(params)
      page.submitted = undefined
      return result
    })
    const clear = vi.fn()
    const result = chat.send(user.text, [], clear)
    await vi.advanceTimersByTimeAsync(200)
    const sendId = input.mock.calls.at(-1)![0].sendId
    expect(input.mock.calls.at(-1)![0].action).toBe('submit')
    chat.dispose()
    await vi.advanceTimersByTimeAsync(100)
    expect(await result).toBe(false)
    expect(clear).not.toHaveBeenCalled()
    page.submitted = sendId
    page.entries = [user]
    page.after = 'new'
    await vi.advanceTimersByTimeAsync(1000)
    expect(clear).toHaveBeenCalledOnce()
    const reads = read.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(read).toHaveBeenCalledTimes(reads)
  })

  it('切走对话后转录与原稿不符、其他端接管或一直没有回执时不清除原稿，并停止回读', async () => {
    for (const scenario of ['不符', '接管', '无回执', '未写回车']) {
      const { chat, page, read, input } = await setup()
      const clear = vi.fn()
      const result = chat.send(user.text, [], clear)
      if (scenario !== '未写回车') await vi.advanceTimersByTimeAsync(200)
      chat.dispose()
      await vi.advanceTimersByTimeAsync(100)
      expect(await result).toBe(false)
      expect(input.mock.calls.some(([p]) => p.action === 'submit')).toBe(scenario !== '未写回车')
      if (scenario === '不符') Object.assign(page, { entries: [{ ...user, text: '另一条' }], after: 'new' })
      if (scenario === '接管') page.submitted = 'other'
      await vi.advanceTimersByTimeAsync(60_000)
      const reads = read.mock.calls.length
      await vi.advanceTimersByTimeAsync(60_000)
      expect(read).toHaveBeenCalledTimes(reads)
      expect(clear).not.toHaveBeenCalled()
    }
  })

  it('目标确认回车在写入前被拒绝时按未发送处理，可以重新发送', async () => {
    const { chat, page, input, state, show } = await setup()
    const normal = input.getMockImplementation()!
    input.mockImplementation(async (params) => {
      if (params.action !== 'submit') return normal(params)
      page.revision = 'taken-over'
      show(lines())
      throw Object.assign(new Error('终端聊天请求无效'), { code: 'term_input_rejected' })
    })
    const result = chat.send(user.text)
    await vi.advanceTimersByTimeAsync(1500)
    expect(await result).toBe(false)
    expect(state().submission?.item).toMatchObject({ sendError: 'failed' })
    expect(state()).toMatchObject({ canRetry: true, writable: true })
    input.mockImplementation(normal)
    const again = chat.retry!(state().submission!.item.id)
    await vi.advanceTimersByTimeAsync(200)
    page.entries = [user]
    page.after = 'new'
    await vi.advanceTimersByTimeAsync(300)
    page.entries = []
    expect(await again).toBe(true)
    expect(state().submission).toBeUndefined()
    chat.dispose()
  })

  it('增量报告回退时撤下旧分支并接上新提问，不影响本次投递核对', async () => {
    const { chat, page, state } = await setup()
    page.entries = [{ ...user, id: 'a', text: '一' }, { ...user, id: 'dead', text: '错' }, { id: 'dead-r', kind: 'assistant', text: '旧回复' }]
    page.after = 'old'
    await vi.advanceTimersByTimeAsync(1300)
    page.entries = []
    const result = chat.send(user.text)
    await vi.advanceTimersByTimeAsync(200)
    Object.assign(page, { entries: [user], after: 'new', rewindFrom: 'dead' })
    await vi.advanceTimersByTimeAsync(300)
    Object.assign(page, { entries: [], rewindFrom: undefined })
    expect(await result).toBe(true)
    expect(state().items.map(({ id }) => id)).toEqual(['a', 'new'])
    expect(state()).toMatchObject({ delivery: 'verified', submission: undefined })
    chat.dispose()
  })

  it('回退点不在已加载范围内时先只显示新内容，发送结束后整页重读', async () => {
    const { chat, page, read, state } = await setup()
    page.entries = [{ ...user, id: 'late', text: '较新' }]
    page.after = 'old'
    await vi.advanceTimersByTimeAsync(1300)
    Object.assign(page, { entries: [user], after: 'new', rewindFrom: 'not-loaded' })
    await vi.advanceTimersByTimeAsync(1200)
    expect(state().items.map(({ id }) => id)).toEqual(['new'])
    expect(state().hasEarlier).toBe(false)
    Object.assign(page, { entries: [{ ...user, id: 'a', text: '一' }, user], rewindFrom: undefined, before: undefined })
    await vi.advanceTimersByTimeAsync(1200)
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ after: undefined }))
    expect(state().items.map(({ id }) => id)).toEqual(['a', 'new'])
    chat.dispose()
  })

  it('刚在终端按过键、聊天还没读到新版本时，第一次发送直接采用新版本', async () => {
    const { chat, page, input } = await setup()
    page.revision = 'terminal-typed'
    const result = chat.send(user.text)
    await vi.advanceTimersByTimeAsync(200)
    page.entries = [user]
    page.after = 'new'
    await vi.advanceTimersByTimeAsync(300)
    page.entries = []
    expect(await result).toBe(true)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    chat.dispose()
  })

  it('等待回执时一次读取失败不立即判为未确认', async () => {
    const { chat, page, read, state } = await setup()
    const result = chat.send(user.text)
    await vi.advanceTimersByTimeAsync(200)
    read.mockRejectedValueOnce(new Error('断线'))
    await vi.advanceTimersByTimeAsync(300)
    expect(state().sending).toBe(true)
    page.entries = [user]
    page.after = 'new'
    await vi.advanceTimersByTimeAsync(500)
    page.entries = []
    expect(await result).toBe(true)
    expect(state()).toMatchObject({ delivery: 'verified', submission: undefined })
    chat.dispose()
  })

  it('相同旧正文不算新回执，超时后只清一次迟到回执对应的原稿', async () => {
    const { chat, page, input, state } = await setup()
    page.entries = [{ ...user, id: 'old' }]
    page.after = 'old'
    const clear = vi.fn()
    const result = chat.send(user.text, [], clear)
    await vi.advanceTimersByTimeAsync(200)
    page.entries = []
    await vi.advanceTimersByTimeAsync(300)
    expect(state().delivery).toBe('submitted')
    // Hook 已确认提交时多等转录一会儿（其他 UserPromptSubmit Hook 可能拖慢写入），期间仍在发送中。
    await vi.advanceTimersByTimeAsync(25_000)
    expect(state()).toMatchObject({ sending: true, delivery: 'submitted' })
    await vi.advanceTimersByTimeAsync(5500)
    expect(await result).toBe(false)
    expect(state().delivery).toBe('unknown')
    expect(state().submission?.item).toMatchObject({ text: user.text, pending: false, sendError: 'unconfirmed' })
    expect(terminalSubmittingId(state())).toBeUndefined()
    expect(clear).not.toHaveBeenCalled()
    page.entries = [user]
    page.after = 'after'
    await vi.advanceTimersByTimeAsync(2500)
    expect(clear).toHaveBeenCalledOnce()
    expect(state()).toMatchObject({ delivery: 'verified', error: null, submission: undefined })
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    await vi.advanceTimersByTimeAsync(4100)
    expect(state().delivery).toBeUndefined()
    chat.dispose()
  })
  it.each(['正文一致', '正文不符', '回车未获目标确认'])('高延迟下提交 Hook 丢失，%s时按转录核对', async (scenario) => {
    const { chat, page, read, input, state } = await setup()
    const original = read.getMockImplementation()!
    const write = input.getMockImplementation()!
    const network = () => new Promise<void>(resolve => setTimeout(resolve, 1000))
    read.mockImplementation(async params => {
      const result = await original(params)
      await network()
      return result
    })
    input.mockImplementation(async params => {
      const result = await write(params)
      if (params.action === 'submit') {
        // CLI 已收下消息，但 Hook 没有送达 daemon。
        page.submitted = undefined
        page.entries = [{ ...user, text: scenario === '正文不符' ? '另一条' : user.text }]
        page.after = 'new'
        if (scenario === '回车未获目标确认') throw new Error('结果未知')
      }
      await network()
      return result
    })
    const clear = vi.fn()
    let sent: boolean | undefined
    void chat.send(user.text, [], clear).then(result => { sent = result })
    await vi.advanceTimersByTimeAsync(5000)
    // 先给 Hook 留出到达时间，不凭刚读到的增量立即确认。
    expect(sent).toBeUndefined()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(sent).toBe(scenario === '正文一致')
    if (scenario === '正文一致') expect(state()).toMatchObject({ sending: false, error: null, submission: undefined })
    else expect(state().error).toBeTruthy()
    expect(clear).not.toHaveBeenCalled()
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    chat.dispose()
  })

  it('回执晚于转录时保留首条核对结果，不把增量本身当成发送成功', async () => {
    const { chat, page, state } = await setup()
    const result = chat.send('继续')
    const preview = state().submission?.item
    expect(preview).toMatchObject({ text: user.text, pending: true })
    expect(terminalChatItems(state().items, state().submission)).toEqual([preview])
    expect(terminalSubmittingId(state())).toBe(preview?.id)
    await vi.advanceTimersByTimeAsync(200)
    const submitted = page.submitted
    page.submitted = undefined
    page.entries = [user]
    page.after = 'new'
    await vi.advanceTimersByTimeAsync(250)
    expect(state().delivery).toBe('sending')
    expect(terminalChatItems(state().items, state().submission)).toEqual(state().items)
    expect(terminalSubmittingId(state())).toBe(user.id)
    page.entries = []
    page.submitted = submitted
    await vi.advanceTimersByTimeAsync(300)
    expect(await result).toBe(true)
    expect(state().delivery).toBe('verified')
    expect(state().submission).toBeUndefined()
    chat.dispose()
  })
  it('发送前的增量页停在分页上限时先追读到末尾，回执与新记录都到达后算发送成功', async () => {
    const { chat, page, state, read } = await setup()
    read.mockImplementationOnce(async () => ({ ...page, entries: [{ ...user, id: 'older', text: '旧' }], after: 'p1', incompleteTail: true }))
    const result = chat.send(user.text)
    await vi.advanceTimersByTimeAsync(200)
    page.entries = [user]
    page.after = 'next'
    await vi.advanceTimersByTimeAsync(600)
    expect(await result).toBe(true)
    expect(state()).toMatchObject({ delivery: 'verified', error: null })
    chat.dispose()
  })
  it('CLI 正在写半行而无法界定新记录时，只凭本次 Hook 回执确认提交，不报失败', async () => {
    const { chat, page, state, input } = await setup()
    page.incompleteTail = true
    const result = chat.send(user.text)
    await vi.advanceTimersByTimeAsync(1200)
    expect(await result).toBe(true)
    expect(state()).toMatchObject({ delivery: 'accepted', error: null })
    expect(input.mock.calls.filter(([p]) => p.action === 'submit')).toHaveLength(1)
    chat.dispose()
  })
  it.each(['整页重读', '先重读后写入', '没有重合记录', '同批多条', '重放旧记录', '核对后重读', '只见回复'])('Hook 已确认提交时，%s 也能自动核对，不要求检查终端', async (reason) => {
    const { chat, page, state, input } = await setup()
    const old = { ...user, id: 'old' }
    const reply = { kind: 'assistant', id: 'reply', text: '好的' } as const
    page.entries = [old]
    page.after = 'old'
    await vi.advanceTimersByTimeAsync(1300)
    page.entries = []
    const clear = vi.fn()
    const errors: unknown[] = []
    const result = chat.send(user.text, [], clear).then((sent) => { if (sent) clear(); return sent })
    await vi.advanceTimersByTimeAsync(200)
    const next = async (patch: Partial<TerminalChatReadResult>) => {
      Object.assign(page, { reset: undefined, entries: [] }, patch)
      await vi.advanceTimersByTimeAsync(260)
      errors.push(state().error)
      Object.assign(page, { reset: undefined, entries: [] })
    }
    const submitted = page.submitted
    if (reason === '整页重读') await next({ reset: true, after: 'n1', entries: [old, user] })
    if (reason === '先重读后写入') {
      await next({ reset: true, after: 'n1', entries: [old] })
      // 旧的同文提问不能当成本次回显。
      expect(clear).not.toHaveBeenCalled()
      await next({ after: 'n2', entries: [user] })
    }
    if (reason === '没有重合记录') await next({ reset: true, after: 'n1', entries: [{ ...user, id: 'else', text: '别的' }] })
    if (reason === '同批多条') await next({ after: 'n1', entries: [user, reply, { ...user, id: 'later', text: '另一条' }] })
    if (reason === '重放旧记录') {
      await next({ after: 'n1', entries: [old] })
      expect(clear).not.toHaveBeenCalled()
      await next({ after: 'n2', entries: [user] })
    }
    if (reason === '核对后重读') {
      page.submitted = undefined
      await next({ after: 'n1', entries: [user] })
      await next({ reset: true, after: 'n2', entries: [old, user] })
      expect(clear).not.toHaveBeenCalled()
      await next({ submitted })
    }
    if (reason === '只见回复') await next({ after: 'n1', entries: [reply] })
    await vi.advanceTimersByTimeAsync(300)
    expect(await result).toBe(true)
    expect(errors.every((error) => !error)).toBe(true)
    expect(state()).toMatchObject({ delivery: ['没有重合记录', '只见回复'].includes(reason) ? 'accepted' : 'verified', error: null })
    expect(clear).toHaveBeenCalledOnce()
    expect(input.mock.calls.filter(([p]) => p.action === 'submit')).toHaveLength(1)
    chat.dispose()
  })
  it.each(['正文', '图片', '多条都不符'])('%s 不匹配，保留草稿且不补发', async (reason) => {
    const { chat, page, state, input } = await setup()
    const clear = vi.fn()
    const result = chat.send(user.text, reason === '图片' ? ['/tmp/one.png'] : [], clear)
    await vi.advanceTimersByTimeAsync(300)
    page.entries = reason === '正文' ? [{ ...user, text: '继' }]
      : reason === '图片' ? [user] : [{ ...user, text: '甲' }, { ...user, id: 'second', text: '乙' }]
    page.after = 'next'
    await vi.advanceTimersByTimeAsync(3600)
    expect(await result).toBe(false)
    expect(state().delivery).toBe('mismatch')
    expect(state().error).toContain('草稿')
    expect(clear).not.toHaveBeenCalled()
    expect(input.mock.calls.filter(([p]) => p.action === 'submit')).toHaveLength(1)
    chat.dispose()
  })
  it('首次发送尚无转录文件，只有 Hook 时不显示完整核对成功', async () => {
    const { chat, page, state } = await setup()
    page.unavailable = true
    page.after = undefined
    const result = chat.send(user.text)
    await vi.advanceTimersByTimeAsync(600)
    expect(await result).toBe(true)
    expect(state().delivery).toBe('accepted')
    expect(terminalChatItems(state().items, state().submission)).toMatchObject([{ text: user.text }])
    expect(terminalSubmittingId(state())).toBeUndefined()
    page.unavailable = false
    page.entries = [user]
    page.after = 'first'
    await vi.advanceTimersByTimeAsync(1500)
    expect(terminalChatItems(state().items, state().submission)).toMatchObject([{ id: user.id, text: user.text }])
    expect(state().submission).toBeUndefined()
    chat.dispose()
  })
  it('仅凭 Hook 确认的发送不再显示发送中，转录晚到且整页替换时也只显示一次', async () => {
    const { chat, page, state } = await setup()
    page.unavailable = true
    page.after = undefined
    const result = chat.send(user.text)
    await vi.advanceTimersByTimeAsync(600)
    expect(await result).toBe(true)
    expect(state().submission?.item).toMatchObject({ pending: false })
    await vi.advanceTimersByTimeAsync(5000)
    page.unavailable = false
    page.reset = true
    page.before = undefined
    page.entries = [{ ...user, id: 'other', text: '别的' }, user]
    page.after = 'first'
    await vi.advanceTimersByTimeAsync(1300)
    page.reset = false
    page.entries = []
    expect(state().submission).toBeUndefined()
    expect(terminalChatItems(state().items, state().submission).map(({ id }) => id)).toEqual(['other', user.id])
    chat.dispose()
  })
  it('分支首次写出转录早于提交 Hook 时，继承历史和新消息各显示一次', async () => {
    vi.useFakeTimers()
    const old = { ...user, id: 'inherited', text: '分支来源的消息' }
    const { chat, page, state } = fixture(undefined, {
      entries: [old], writable: true, revision: '0', after: 'inherited', inheritedHistory: true, deliveryCheck: false,
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(state().items).toMatchObject([old])
    page.entries = []
    const sending = chat.send(user.text)
    await vi.advanceTimersByTimeAsync(200)
    const submitted = page.submitted
    expect(submitted).toBeDefined()
    Object.assign(page, { submitted: undefined, after: 'branch', entries: [old, user], reset: true, deliveryCheck: true })
    delete page.inheritedHistory
    await vi.advanceTimersByTimeAsync(250)
    expect(terminalChatItems(state().items, state().submission)).toMatchObject([old, user])
    expect(state().delivery).toBe('sending')

    Object.assign(page, { submitted, entries: [], reset: false })
    await vi.advanceTimersByTimeAsync(350)
    expect(await sending).toBe(true)
    expect(state()).toMatchObject({ delivery: 'accepted', error: null, submission: undefined })
    expect(state().items).toMatchObject([old, user])
    chat.dispose()
  })
  it('终端事件抢先到达也不吞掉回执，真实图片数决定可移除的前缀数量', async () => {
    vi.useFakeTimers()
    let emit!: (name: string, payload: unknown) => void
    const { chat, page, input, state, read } = fixture((listener) => { emit = listener; return () => {} })
    page.deliveryCheck = page.chatEvents = true
    await vi.advanceTimersByTimeAsync(0)
    const text = '[Image #7] 是正文'
    const result = chat.send(text, ['/tmp/1.png'])
    await vi.advanceTimersByTimeAsync(275)
    page.entries = [{ ...user, text: '[Image #1]\n\n' + text, imageCount: 1 }]
    page.after = 'new'
    const before = read.mock.calls.length
    for (let i = 0; i < 10; i++) emit('term.chatChanged', { termId: 't', sessionId: 's' })
    await vi.advanceTimersByTimeAsync(100)
    expect(read.mock.calls).toHaveLength(before + 2) // 合并到一次回读，成功后刷新一次可操作状态。
    await vi.advanceTimersByTimeAsync(300)
    expect(await result).toBe(true)
    expect(state().delivery).toBe('verified')
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['image', 'paste', 'submit'])
    chat.dispose()
  })
  it('提交 Hook 先于转录时，事件触发的回读不会推迟轮询兜底', async () => {
    vi.useFakeTimers()
    let emit!: Parameters<NonNullable<TerminalChatRpc['subscribe']>>[0]
    const { chat, page, state } = fixture((listener) => { emit = listener; return () => {} })
    page.deliveryCheck = true
    await vi.advanceTimersByTimeAsync(0)
    const sent = chat.send(user.text)
    await vi.advanceTimersByTimeAsync(200)
    emit('term.activity', { termId: 't' })
    await vi.advanceTimersByTimeAsync(100)
    expect(state().delivery).toBe('submitted')
    page.entries = [user]
    page.after = 'new'
    await vi.advanceTimersByTimeAsync(140)
    expect(state().delivery).toBe('verified')
    expect(await sent).toBe(true)
    chat.dispose()
  })
  it('正文不符时保持错误提示，允许显式提交修改后的草稿', async () => {
    const { chat, page, state, input } = await setup()
    const result = chat.send('第一条')
    await vi.advanceTimersByTimeAsync(200)
    page.entries = [{ ...user, text: '[Image #1]第一条' }]
    page.after = 'new'
    await vi.advanceTimersByTimeAsync(700)
    expect(await result).toBe(false)
    expect(state()).toMatchObject({ delivery: 'mismatch', writable: true })
    expect(input.mock.calls).toHaveLength(2)
    page.entries = []
    const next = chat.send('继续')
    await vi.advanceTimersByTimeAsync(200)
    page.entries = [{ ...user, id: 'newer' }]
    page.after = 'newer'
    await vi.advanceTimersByTimeAsync(400)
    expect(await next).toBe(true)
    expect(state()).toMatchObject({ delivery: 'verified', error: null })
    chat.dispose()
  })
  it.each([true, false])('长文预览相同，按完整摘要判断内容是否一致（%s）', async (same) => {
    const { chat, page, state, input } = await setup()
    const transport = input.getMockImplementation()!
    input.mockImplementationOnce(async (p) => ({ ...await transport(p), bodyDigest: 'complete' }))
    const text = '正文'.repeat(10_000)
    const result = chat.send(text)
    await vi.advanceTimersByTimeAsync(200)
    page.entries = [{ ...user, text: text.slice(0, 16_383) + '…', bodyDigest: same ? 'complete' : 'cut' }]
    page.after = 'new'
    await vi.advanceTimersByTimeAsync(600)
    expect(await result).toBe(same)
    expect(state().delivery).toBe(same ? 'verified' : 'mismatch')
    chat.dispose()
  })
  it('另一端接管后不接受迟到的同文记录和已过期的提交回执', async () => {
    const { chat, page, state } = await setup()
    const clear = vi.fn()
    const result = chat.send('继续', [], clear)
    await vi.advanceTimersByTimeAsync(200)
    const old = page.submitted
    page.submitted = undefined
    page.revision = 'raw-input'
    await vi.advanceTimersByTimeAsync(3400)
    expect(await result).toBe(false)
    expect(state().writable).toBe(true)
    page.submitted = old
    page.entries = [user]
    page.after = 'new'
    await vi.advanceTimersByTimeAsync(1600)
    expect(state().delivery).toBe('unknown')
    expect(clear).not.toHaveBeenCalled()
    chat.dispose()
  })
})

describe('Claude 终端输入框提示', () => {
  const tip = '※ Tip: Use /memory to edit CLAUDE.md'
  it('读输入框下方的原生提示，按 · 拆分，去掉聊天已有的控件和终端按键帮助', () => {
    expect(terminalInputHints([...lines(), tip])).toEqual([tip])
    // lines() 自带的 “? for shortcuts” 不显示。
    expect(terminalInputHints(lines())).toEqual([])
    expect(terminalInputHints([...lines(),
      '⏵⏵ accept edits on (shift+tab to cycle) · Context left until auto-compact: 23%']))
      .toEqual(['Context left until auto-compact: 23%'])
    expect(terminalInputHints([...lines(), '⏸ plan mode on · esc to interrupt'])).toEqual([])
  })
  it('按键提示只能在终端里按，一律不显示；正文里的按键说明照常显示', () => {
    for (const hint of ['? for shortcuts', '← for agents', '← 1 agent', '← 3 agents', '⏵⏵ auto mode on · ← 3 agents', '↑/↓ to navigate', '↑ to edit queued messages',
      'Press up to edit queued messages', 'ctrl+g to edit in Vim', 'shift+tab to cycle', '-- INSERT --']) {
      expect(terminalInputHints([...lines(), hint])).toEqual([])
    }
    // 普通英文不能当成按键，提示正文里的按键说明也要留下。
    expect(terminalInputHints([...lines(), 'Up to 5 files changed'])).toEqual(['Up to 5 files changed'])
    expect(terminalInputHints([...lines(), '※ Tip: press ctrl+r to view full output']))
      .toEqual(['※ Tip: press ctrl+r to view full output'])
  })
  it('后台任务计数和窄屏截断的残段不显示，其余提示保留', () => {
    for (const hint of ['⏵⏵ auto mode on · 1 shell · …', '⏵⏵ bypass permissions on (shift+tab to cycle) · 2 shells, 1 monitor · ↓ to manage',
      '1 shell · ← for agents', '3 background tasks', '1 background dynamic workflow', '2 Artifact comment monitors', '1 MCP task', '1 she…', '1 …', '↓ to…', '↓ …', 'esc…']) {
      expect(terminalInputHints([...lines(), hint]), hint).toEqual([])
    }
    // 未显示权限档位时，计数所在行同样是固定行，上方的 statusLine 不能露出来。
    expect(terminalInputHints(['❯ old', rule, '❯ ', rule, 'git:main | ~/repo', '1 shell · ↓ to manage'])).toEqual([])
    expect(terminalInputHints([...lines(), '⏵⏵ auto mode on · 1 shell · Context left until auto-compact: 9%']))
      .toEqual(['Context left until auto-compact: 9%'])
    expect(terminalInputHints([...lines(), '5 files changed · 2 tasks need your input'])).toEqual(['5 files changed', '2 tasks need your input'])
  })
  it('已发布页面的链接和单个词的徽标不显示，其余提示保留', () => {
    for (const hint of ['⧉ index', 'index', '◆ preview', '⧉ welcome page draft', '⏵⏵ auto mode on · ⧉ index · 1 shell · ← for agents',
      '⏵⏵ auto mode on · 2 shells · ⧉ ind…']) {
      expect(terminalInputHints([...lines(), hint]), hint).toEqual([])
    }
    expect(terminalInputHints(['❯ old', rule, '❯ ', rule, 'git:main | ~/repo', '⧉ index · ← for agents'])).toEqual([])
    expect(terminalInputHints([...lines(), '⏵⏵ auto mode on · ⧉ index · Context left until auto-compact: 9%', tip]))
      .toEqual(['Context left until auto-compact: 9%', tip])
  })
  it('不显示用户配置的 statusLine', () => {
    const status = 'git:test | Opus 5.5 medium | 5h:59% 09:30 · 7d:88% 12-14 21:00 · ←…'
    const input = ['❯ old', rule, '❯ ', rule]
    // statusLine 在权限档位与按键提示行之上，固定行之后的原生提示照常显示。
    expect(terminalInputHints([...input, 'git:main | ~/repo', '⏵⏵ auto mode on (shift+tab to cycle) · Context left until auto-compact: 9%', tip]))
      .toEqual(['Context left until auto-compact: 9%', tip])
    // 读不到固定行时，按额度百分比识别 statusLine。
    expect(terminalInputHints([...input, status])).toEqual([])
    expect(terminalInputHints([...input, status, tip])).toEqual([tip])
  })
  it('窄屏重绘缺少固定行或同一行混入输出时，只取能单独识别的提示', () => {
    const input = [rule, '❯ ', rule]
    expect(terminalInputHints([...input, 'git:main | ~/repo', 'return result', '  "ok": true,'])).toEqual([])
    expect(terminalInputHints([...lines(), '⏵⏵ auto mode on · const a = 1 · 2 messages queued', 'git diff --stat', tip]))
      .toEqual(['2 messages queued', tip])
    expect(terminalInputHints([...input, '1 queued message · 5 files changed +42', 'Context left until auto-compact: 9% xyz']))
      .toEqual(['1 queued message'])
  })
  it('补全列表、选择面板和读不到输入框时不取提示', () => {
    expect(terminalInputHints([...lines('/mo'), '❯ /model'])).toEqual([])
    expect(terminalInputHints([...lines(), tip, 'esc to cancel'])).toEqual([])
    expect(terminalInputHints(['❯ old', rule, tip])).toEqual([])
    expect(terminalInputHints(null)).toEqual([])
  })
  it('去重、限长、最多三条', () => {
    const hints = [tip, '1 message queued', '5 files changed', '2 tasks need your input']
    expect(terminalInputHints([...lines(), [tip, ...hints].join(' · ')])).toEqual(hints.slice(0, 3))
    expect(terminalInputHints([...lines(), tip.padEnd(201, 'x')])).toEqual([])
  })
  it('随屏幕进入聊天状态，内容不变时不重建数组', async () => {
    vi.useFakeTimers()
    const f = fixture()
    f.show([...lines(), tip])
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().inputHints).toEqual([tip])
    const previous = f.state().inputHints
    f.show([...lines(), tip])
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().inputHints).toBe(previous)
    f.chat.dispose()
  })
})

describe('Claude 终端权限模式', () => {
  const auto = '⏵⏵ auto mode on (shift+tab to cycle) · ← for agents'
  const manual = '⏸ manual mode on · ← for agents'
  const edits = '⏵⏵ accept edits on (shift+tab to cycle)'
  const plan = '⏸ plan mode on (shift+tab to cycle)'
  const fullAccess = '⏵⏵ bypass permissions on (shift+tab to cycle)'
  async function setup() {
    vi.useFakeTimers()
    const f = fixture()
    f.page.permissionCycle = true
    f.page.status = { state: 'idle', source: 'hook' }
    f.show([...lines(), auto])
    await vi.advanceTimersByTimeAsync(1200)
    return f
  }

  it('只读底栏，不从历史、重复标记或未知模式推断', () => {
    expect(terminalPermissionMode([auto, ...lines()])).toBeUndefined()
    expect(terminalPermissionMode([...lines(), auto, plan])).toBeUndefined()
    expect(terminalPermissionMode([...lines(), fullAccess])).toBe('fullAccess')
    expect(terminalPermissionMode([...lines(), "⏵⏵ don't ask on"])).toBeUndefined()
    expect(terminalPermissionMode([...lines(), manual])).toBe('default')
    expect(terminalPermissionMode([...lines(), '⏸️ plan mode on'])).toBe('plan')
    expect(terminalPermissionMode([...lines(), auto + ' · esc to interrupt'])).toBeUndefined()
  })
  it.each([true, false])('完全访问只认 CLI 原生回显（可用 %s）', async (available) => {
    const { chat, input, show, state } = await setup()
    const result = chat.setPermissionMode('fullAccess')
    await vi.advanceTimersByTimeAsync(10)
    for (const footer of [manual, edits, plan, available ? fullAccess : auto]) {
      show([...lines(), footer])
      await vi.advanceTimersByTimeAsync(200)
    }
    expect(await result).toBe(available)
    expect(state().permissionMode).toBe(available ? 'fullAccess' : 'auto')
    expect(state().fullAccessAvailable).toBe(available)
    expect(input).toHaveBeenCalledTimes(4)
    if (!available) {
      expect(state().error).toContain('当前对话未提供「完全访问」')
      expect(await chat.setPermissionMode('fullAccess')).toBe(false)
      expect(input).toHaveBeenCalledTimes(4)
    }
    chat.dispose()
  })
  it('目标支持重启时，完全访问不发按键，重启后重新等待 CLI 启动', async () => {
    vi.useFakeTimers()
    const page: TerminalChatReadResult = { entries: [], after: 'end', writable: true, revision: 'r', permissionCycle: true,
      fullAccess: 'restart', status: { state: 'idle', source: 'hook' } }
    let screen = [...lines(), auto]
    let state!: TerminalChatState
    const input = vi.fn()
    const restart = vi.fn(async () => {
      Object.assign(page, { writable: false, status: undefined, processStartedAt: Date.now(), fullAccess: 'granted', revision: 'next' })
      screen = ['WARNING: Claude Code running in Bypass Permissions mode', '❯ 1. No, exit', '2. Yes, I accept']
    })
    const chat = createTerminalChat({ read: async () => ({ ...page }), input, restart }, () => screen, (s) => { state = s }, { termId: 't', sessionId: 's' })
    chat.start()
    await vi.advanceTimersByTimeAsync(1200)
    expect(state.fullAccessRestart).toBe(true)
    const result = chat.setPermissionMode('fullAccess')
    expect(state.permissionTarget).toBe('fullAccess')
    await vi.advanceTimersByTimeAsync(10)
    expect(await result).toBe(true)
    expect(restart).toHaveBeenCalledExactlyOnceWith({ termId: 't', sessionId: 's', revision: 'r', access: 'fullAccess' })
    await vi.advanceTimersByTimeAsync(1200)
    // CLI 首次使用时的风险确认交给用户在终端选择。
    expect(state).toMatchObject({ writable: false, fullAccessRestart: false, notice: 'Claude 正在确认是否接受完全访问的风险，请到终端选择。' })
    screen = []
    await vi.advanceTimersByTimeAsync(1200)
    expect(state).toMatchObject({ starting: true, notice: null })
    Object.assign(page, { writable: true, status: { state: 'idle', source: 'hook' } })
    screen = [...lines(), fullAccess]
    await vi.advanceTimersByTimeAsync(1200)
    expect(state).toMatchObject({ writable: true, permissionMode: 'fullAccess', fullAccessAvailable: true, fullAccessRestart: false })
    expect(input).not.toHaveBeenCalled()
    chat.dispose()
  })
  it('用户确认重启开放后，从计划模式可以经过完全访问切到替我批准', async () => {
    const { chat, page, input, show, state } = await setup()
    page.fullAccess = 'granted'
    show([...lines(), fullAccess])
    await vi.advanceTimersByTimeAsync(1200)
    show([...lines(), plan])
    await vi.advanceTimersByTimeAsync(1200)
    const result = chat.setPermissionMode('auto')
    await vi.advanceTimersByTimeAsync(10)
    for (const footer of [fullAccess, auto]) {
      show([...lines(), footer])
      await vi.advanceTimersByTimeAsync(200)
    }
    expect(await result).toBe(true)
    expect(state().permissionMode).toBe('auto')
    expect(input).toHaveBeenCalledTimes(2)
    chat.dispose()
  })
  it('重启失败时保留原会话并提示', async () => {
    vi.useFakeTimers()
    const page: TerminalChatReadResult = { entries: [], after: 'end', writable: true, revision: 'r', permissionCycle: true,
      fullAccess: 'restart', status: { state: 'idle', source: 'hook' } }
    let state!: TerminalChatState
    const chat = createTerminalChat({ read: async () => ({ ...page }), input: vi.fn(), restart: async () => { throw new Error() } },
      () => [...lines(), auto], (s) => { state = s }, { termId: 't', sessionId: 's' })
    chat.start()
    await vi.advanceTimersByTimeAsync(1200)
    const result = chat.setPermissionMode('fullAccess')
    await vi.advanceTimersByTimeAsync(10)
    expect(await result).toBe(false)
    expect(state).toMatchObject({ sending: false, error: '未能重启对话，请在终端查看当前状态。', permissionMode: 'auto' })
    chat.dispose()
  })
  it('已知计划模式之后是完全访问时，切换替我批准不代为经过完全访问', async () => {
    const { chat, input, show, state } = await setup()
    show([...lines(), fullAccess])
    await vi.advanceTimersByTimeAsync(1200)
    show([...lines(), plan])
    await vi.advanceTimersByTimeAsync(1200)
    expect(await chat.setPermissionMode('auto')).toBe(false)
    expect(state().permissionMode).toBe('plan')
    expect(input).not.toHaveBeenCalled()
    chat.dispose()
  })
  it('逐次等待真实模式回显，已选中和连点不重复写入', async () => {
    const { chat, input, show, state } = await setup()
    expect(await chat.setPermissionMode('auto')).toBe(true)
    expect(input).not.toHaveBeenCalled()
    const result = chat.setPermissionMode('plan')
    expect(await chat.setPermissionMode('default')).toBe(false)
    await vi.advanceTimersByTimeAsync(500)
    expect(state().permissionMode).toBe('auto')
    expect(state().permissionTarget).toBe('plan')
    expect(input).toHaveBeenCalledTimes(1)
    for (const footer of [manual, edits, plan]) {
      show([...lines(), footer])
      await vi.advanceTimersByTimeAsync(200)
    }
    expect(await result).toBe(true)
    expect(state().permissionMode).toBe('plan')
    expect(state().permissionTarget).toBeUndefined()
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(Array(3).fill('cyclePermission'))
    chat.dispose()
  })
  it.each(['审批', '草稿', '超时', '切视图'])('%s 时停止切换，不重发', async (reason) => {
    const { chat, input, show } = await setup()
    const result = chat.setPermissionMode('plan')
    await vi.advanceTimersByTimeAsync(30)
    if (reason === '审批') show([...lines(), manual, '❯ 1. Yes', 'Enter to confirm'])
    if (reason === '草稿') show([...lines('draft'), manual])
    if (reason === '切视图') {
      chat.setVisible?.(false)
      chat.setVisible?.(true)
      show([...lines(), manual])
    }
    // 画面一直没有反应时可能只是延迟大，多等一会儿才放弃。
    await vi.advanceTimersByTimeAsync(reason === '超时' ? 19_000 : 3500)
    expect(await result).toBe(false)
    expect(input).toHaveBeenCalledTimes(1)
    chat.dispose()
  })
  it('最后一步回显过程中暂时无法读屏，重新等待稳定回显，不重发按键', async () => {
    const { chat, input, show } = await setup()
    const result = chat.setPermissionMode('default')
    await vi.advanceTimersByTimeAsync(10)
    show([...lines(), manual])
    await vi.advanceTimersByTimeAsync(80)
    show(null)
    await vi.advanceTimersByTimeAsync(80)
    show([...lines(), manual])
    await vi.advanceTimersByTimeAsync(180)
    expect(await result).toBe(true)
    expect(input).toHaveBeenCalledOnce()
    chat.dispose()
  })
  it.each(['接管', '审批', '断线'])('最后一步已看到目标模式但发生%s时不能确认切换', async (reason) => {
    const { chat, input, show, page, state, read } = await setup()
    const result = chat.setPermissionMode('default')
    await vi.advanceTimersByTimeAsync(10)
    show([...lines(), manual])
    if (reason === '接管') page.revision = 'other'
    if (reason === '审批') page.status = { state: 'blocked', source: 'hook' }
    if (reason === '断线') read.mockRejectedValueOnce(new Error('disconnected'))
    await vi.advanceTimersByTimeAsync(200)
    expect(await result).toBe(false)
    expect(state().error).toContain('未能确认权限模式')
    expect(state().permissionTarget).toBeUndefined()
    expect(input).toHaveBeenCalledOnce()
    chat.dispose()
  })
  it('无此模式时走完一圈即停，旧服务不可切换', async () => {
    const { chat, input, show, page, state } = await setup()
    show([...lines(), manual])
    await vi.advanceTimersByTimeAsync(1200)
    const result = chat.setPermissionMode('auto')
    await vi.advanceTimersByTimeAsync(10)
    for (const footer of [edits, plan, manual]) {
      show([...lines(), footer])
      await vi.advanceTimersByTimeAsync(200)
    }
    expect(await result).toBe(false)
    expect(state().error).toContain('当前对话未提供「替我批准」')
    page.permissionCycle = false
    await vi.advanceTimersByTimeAsync(1200)
    expect(await chat.setPermissionMode('plan')).toBe(false)
    expect(input).toHaveBeenCalledTimes(3)
    chat.dispose()
  })
})

describe('终端聊天', () => {
  it('仅在支持的服务上打开思考强度面板，不代选持久化档位', async () => {
    vi.useFakeTimers()
    const { chat, input, page } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    expect(await chat.send('/effort')).toBe(false)
    page.effortPicker = true
    await vi.advanceTimersByTimeAsync(1200)
    expect(await chat.send('/effort high')).toBe(false)
    expect(input).not.toHaveBeenCalled()
    const sent = chat.send('/effort')
    await vi.advanceTimersByTimeAsync(200)
    expect(await sent).toBe(true)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['command', 'submit'])
    chat.dispose()
  })
  it('仅接受当前输入区，排除历史、未发草稿和弹窗', () => {
    expect(claudePrompt(lines())).toBe('')
    expect(claudePrompt(lines('用户输入'))).toBe('用户输入')
    expect(claudePrompt([...lines(), '❯ 1. Yes', 'Enter to confirm'])).toBeNull()
    expect(claudePrompt(['❯ 1. Yes'])).toBeNull()
  })
  it('同一发送依次核对图片、折叠长文本与提交，拒绝连点', async () => {
    vi.useFakeTimers()
    const { chat, input } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    const sent = chat.send('多行\n'.repeat(3000), ['/tmp/1.png'])
    expect(await chat.send('duplicate')).toBe(false)
    await vi.advanceTimersByTimeAsync(800)
    expect(await sent).toBe(true)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['image', 'paste', 'submit'])
    expect(new Set(input.mock.calls.map(([p]) => p.sendId)).size).toBe(1)
    chat.dispose()
  })
  it('用户主动发送的 CLI 命令核对回显后提交，回显不一致不写回车', async () => {
    vi.useFakeTimers()
    const { chat, input, show } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    const sent = chat.send('/model sonnet ')
    await vi.advanceTimersByTimeAsync(200)
    expect(await sent).toBe(true)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['command', 'submit'])
    expect(await chat.send('/permissions', ['/tmp/a.png'])).toBe(false)
    const changed = chat.send('/permissions')
    await vi.advanceTimersByTimeAsync(90)
    show(['❯ 1. Yes', 'Enter to confirm'])
    // 找不到输入框时按重绘等待完整回显，超时仍不写回车。
    await vi.advanceTimersByTimeAsync(3200)
    expect(await changed).toBe(false)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['command', 'submit', 'command'])
    chat.dispose()
  })
  it('权限按钮允许输入框下方同名的命令补全，提交一次后由用户操作权限面板', async () => {
    vi.useFakeTimers()
    const { chat, input, show, state } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    const sent = chat.send('/permissions')
    await vi.advanceTimersByTimeAsync(10)
    show([...lines('/permissions').slice(0, -1),
      '  ❯ /permissions                Manage allow and deny tool permission rules',
      '    /fewer-permission-prompts   Pre-approve safe read-only commands'])
    await vi.advanceTimersByTimeAsync(300)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['command', 'submit'])
    expect(await sent).toBe(true)
    expect(state().error).toBeNull()
    chat.dispose()
  })
  it.each([
    ['❯ /permissions-extra   Other command'],
    ['❯ /model   Select model'],
    ['❯ /permissions   Manage rules', 'Enter to confirm'],
    ['❯ /permissions   Manage rules', '❯ 1. Yes'],
    ['❯ 1. Yes'],
  ])('命令回显后遇到其他选项或确认提示时不写回车 %s', async (...footer) => {
    vi.useFakeTimers()
    const { chat, input, show, state } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    const sent = chat.send('/permissions')
    await vi.advanceTimersByTimeAsync(90)
    show([...lines('/permissions'), ...footer])
    await vi.advanceTimersByTimeAsync(300)
    expect(await sent).toBe(false)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['command'])
    expect(state().error).toContain('命令')
    chat.dispose()
  })
  it('新服务按原样发送模型 ID，旧服务保留原生命令，等待会话回报再更新模型', async () => {
    vi.useFakeTimers()
    const { chat, page, state, input } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    const command = '/model Gateway/Model-V2[1m]'
    expect(await chat.send(command)).toBe(false)
    expect(input).not.toHaveBeenCalled()
    page.modelIds = true
    page.model = 'sonnet'
    await vi.advanceTimersByTimeAsync(1200)
    const sent = chat.send(command)
    await vi.advanceTimersByTimeAsync(300)
    expect(await sent).toBe(true)
    expect(input.mock.calls[0]?.[0].text).toBe(command)
    expect(state().model).toBe('sonnet')
    page.model = 'Gateway/Model-V2[1m]'
    await vi.advanceTimersByTimeAsync(1200)
    expect(state().model).toBe(page.model)
    chat.dispose()
  })
  it('运行转空闲后短暂解释原问题回填，不误报其他草稿，也不代替用户清空或重发', async () => {
    vi.useFakeTimers()
    const { chat, page, state, show, input } = fixture()
    page.status = { state: 'working', source: 'hook' }
    page.entries = [{ kind: 'user', id: 'u', text: '上次提问' }]
    await vi.advanceTimersByTimeAsync(1200)
    expect(state().working).toBe(true)
    page.entries = []
    page.status = { state: 'idle', source: 'hook' }
    show(lines('其他草稿'))
    await vi.advanceTimersByTimeAsync(600)
    expect(state().notice).toBeNull()
    show(lines('上次提问'))
    await vi.advanceTimersByTimeAsync(1200)
    expect(state().notice).toContain('终端输入框里保留了上一条消息')
    await vi.advanceTimersByTimeAsync(6500)
    expect(state()).toMatchObject({ notice: null, writable: false })
    expect(input).not.toHaveBeenCalled()
    chat.dispose()
  })
  it('CLI 中断后恢复原文时，不显示常驻提示，不自动清空或重发', async () => {
    vi.useFakeTimers()
    const { chat, state, show, input } = fixture()
    show(lines('restored draft'))
    await vi.advanceTimersByTimeAsync(1300)
    expect(state().notice).toBeNull()
    expect(await chat.send('/model opus')).toBe(false)
    expect(state().writable).toBe(false)
    expect(input).not.toHaveBeenCalled()
    show(lines())
    await vi.advanceTimersByTimeAsync(1300)
    expect(state().writable).toBe(true)
    expect(state().notice).toBeNull()
    chat.dispose()
  })
  it('审批、认证命令和未发送的终端内容不允许写入', async () => {
    vi.useFakeTimers()
    const { chat, input, page, show } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    expect(await chat.send(' /login')).toBe(false)
    show(lines('draft'))
    expect(await chat.send('text')).toBe(false)
    page.status = { state: 'blocked', source: 'hook' }
    await vi.advanceTimersByTimeAsync(1300)
    expect(await chat.send('text')).toBe(false)
    await chat.stop()
    expect(input).not.toHaveBeenCalled()
    chat.dispose()
  })
  it('粘贴时切回终端会取消回车，暂停读记录，返回后恢复', async () => {
    vi.useFakeTimers()
    const { chat, read, input } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    const sent = chat.send('hello')
    await vi.advanceTimersByTimeAsync(90)
    chat.setVisible?.(false)
    const count = read.mock.calls.length
    await vi.advanceTimersByTimeAsync(3000)
    expect(await sent).toBe(false)
    expect(read).toHaveBeenCalledTimes(count)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste'])
    chat.setVisible?.(true)
    expect(read).toHaveBeenCalledTimes(count + 1)
    chat.dispose()
  })
  it.each([
    ['a b', 'ab'],
    ['a\u00a0b', 'ab'],
    ['a\u200b b', 'ab'],
    ['> /branch\u200b  说明', '> /branch 说明'],
    ['a  b', 'a b'],
    ['  indented', 'indented'],
    ['a\n    b', 'a\n    b'], // 屏幕续行含两格 CLI 前缀，实际只回显了两格缩进。
    ['a\tb', 'a b'],
    ['a\n\nb', 'a\n  b'],
    ['a\nb', 'a\n\n  b'],
    ['a\nb', 'a\n  \n  b'],
    ['a\n\n  b', 'a\n\n  b'],
  ])('回显的重要空白不匹配时不提交 %j', async (text, visible) => {
    vi.useFakeTimers()
    const { chat, input, show } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    const result = chat.send(text)
    await vi.advanceTimersByTimeAsync(10)
    show(lines(visible))
    await vi.advanceTimersByTimeAsync(5500)
    expect(await result).toBe(false)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste'])
    chat.dispose()
  })
  it.each([
    ['a b', 'a b '],
    ['> /branch\u200b 没有参数，也没有 /rename。\n按推荐实施', '> /branch 没有参数，也没有\n  /rename。\n  按推荐实施'],
    ['> 原标题\u00a0(Branch)\n按推荐实施', '> 原标题\n  (Branch)\n  按推荐实施'],
    ['> 原标题\u00a0(Branch)', '> 原标题\n  \u00a0(Branch)'],
    ['a\n\nb', 'a\n  \n  b'],
    ['a\n\n\n  b', 'a\n\n\n    b'],
    ['  a \n  b\n  c', '  a\n    b\n    c'],
    ['hello   world   '.repeat(6), 'hello   world   hello   world   hello   world   hello\n  world   hello   world   hello   world'],
    ['  a  b  ', '  a  b   '],
    ['a\r\n    b', 'a\n      b '],
    ['abc\tdef\tghi', 'abc    def    ghi '],
    ['a\n\tb', 'a\n      b '],
    ['从网页\u2060复制\ufeff的文字', '从网页复制的文字'],
    ['中文测试'.repeat(9), '中文测试'.repeat(7) + '\n  中文测试中文测试 '],
    ['中英文 soft wrap with spaces 中英文 soft wrap with spaces', '中英文 soft wrap with spaces 中英文 soft wrap with\n  spaces '],
    ['/model ' + 'a'.repeat(60), '/model\n  ' + 'a'.repeat(56) + '\n  aaaa'],
    // CLI 软折行不裁空格：连续空格可能折到下一行行首，或独占一行（读屏时被裁成空行）。
    ['Claude 终端聊天  ，fix  对齐codex  chat  手机版全面对立', 'Claude 终端聊天\n   ，fix\n  对齐codex  chat\n   手机版全面对立'],
    ['Claude 终端聊天  ，fix  对齐codex  chat  手机版全面对立', 'Claude 终端聊天\n    ，fix\n  对齐codex  chat\n\n  手机版全面对立'],
    ['说明 loading 管理\n\nClaude  ，fix', '说明 loading 管理\n\n  Claude\n   ，fix'],
    // 单个空格也会在中文恰好占满一行时折到下一行行首。
    ['优化进入Claude 终端聊天 不够流畅 每次打开都会卡一下', '优化进入Claude 终端聊天 不够流畅\n   每次打开都会卡一下'],
    // Windows ConPTY 实录：折行前一行用空格补满到行尾，读屏保留这些显式空格。
    ['修复手机电脑 Claude 终端聊天 排队信息不能后台自动下发，全面扫描Claude 终端聊天没有对齐Codex chat 能力的部分 补齐',
      '修复手机电脑 Claude 终端聊天 排队信息不能后台自动下发，全面扫描Claude         \n  终端聊天没有对齐Codex chat 能力的部分 补齐'],
    ['修复手机电脑 Claude 终端聊天 排队信息不能后台自动下发，全面扫描Claude 终端聊天没有对齐Codex chat 能力的部分 补齐',
      '修复手机电脑 Claude 终端聊天\n  排队信息不能后台自动下发，全面扫描Claude\n  终端聊天没有对齐Codex chat 能力的部分     \n  补齐'],
  ])('接受 Claude 的缩进、折行和 Tab 展示 %j', async (text, visible) => {
    vi.useFakeTimers()
    const { chat, page, input, show } = fixture()
    page.modelIds = true
    await vi.advanceTimersByTimeAsync(1200)
    const result = chat.send(text)
    await vi.advanceTimersByTimeAsync(10)
    show(lines(visible))
    await vi.advanceTimersByTimeAsync(5500)
    expect(await result).toBe(true)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual([text.startsWith('/') ? 'command' : 'paste', 'submit'])
    chat.dispose()
  })
  it.each(['原回显', '已被修改', '审批面板', '仍不可读'])('提交前短暂无法读屏，恢复后为%s', async (frame) => {
    vi.useFakeTimers()
    const { chat, input, show, state } = fixture()
    const text = '文件： index.vue\n组件： Modal → Footer → 确定按钮\n定位：点击后没有反应'
    const echoed = lines(text.replaceAll('\n', '\n  '))
    await vi.advanceTimersByTimeAsync(0)
    const result = chat.send(text)
    await vi.advanceTimersByTimeAsync(120)
    show(null)
    await vi.advanceTimersByTimeAsync(180)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste'])
    expect(state().sending).toBe(true)
    if (frame === '原回显') show(echoed)
    if (frame === '已被修改') show(lines('另一端的草稿'))
    if (frame === '审批面板') show([...echoed, '❯ 1. Yes', 'Enter to confirm'])
    await vi.advanceTimersByTimeAsync(4000)
    const sent = frame === '原回显'
    expect(await result).toBe(sent)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(sent ? ['paste', 'submit'] : ['paste'])
    if (!sent) {
      expect(state()).toMatchObject({ writable: false, error: expect.stringContaining('终端输入未能核对') })
      show(lines())
      await vi.advanceTimersByTimeAsync(1300)
      expect(state().writable).toBe(true)
    }
    chat.dispose()
  })
  it.each([
    ['分隔线未画完', [rule, '❯\u00a0请分析这段内容']],
    ['完整边框内暂时为空', lines()],
    ['完整边框内只画出部分正文', lines('请分析这段内容')],
  ])('粘贴后重绘期间%s，等待完整回显再提交一次', async (_, frame) => {
    vi.useFakeTimers()
    const { chat, input, show } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    const sent = chat.send('请分析这段内容 并给出答案')
    await vi.advanceTimersByTimeAsync(120)
    show(frame)
    await vi.advanceTimersByTimeAsync(300)
    expect(input.mock.calls.map(([params]) => params.action)).toEqual(['paste'])
    show(lines('请分析这段内容\n  并给出答案'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(await sent).toBe(true)
    expect(input.mock.calls.map(([params]) => params.action)).toEqual(['paste', 'submit'])
    chat.dispose()
  })
  it('提交复核通过后直接写回车，不在同一次发送里再等一帧', async () => {
    vi.useFakeTimers()
    const { chat, input, readScreen } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    const sent = chat.send('你好')
    await vi.advanceTimersByTimeAsync(120)
    readScreen.mockReturnValue(null).mockReturnValueOnce(lines('你好'))
    await vi.advanceTimersByTimeAsync(2500)
    expect(await sent).toBe(true)
    expect(input.mock.calls.map(([params]) => params.action)).toEqual(['paste', 'submit'])
    chat.dispose()
  })
  it('完整的 xterm 回显和对应提交事件到达后，提前结束两段轮询等待', async () => {
    vi.useFakeTimers()
    let emit!: Parameters<NonNullable<TerminalChatRpc['subscribe']>>[0]
    let parsed!: () => void
    const unsubscribe = vi.fn()
    const { chat, input, show, state, read } = fixture((listener) => {
      emit = listener
      return () => {}
    }, undefined, (listener) => { parsed = listener; return unsubscribe })
    await vi.advanceTimersByTimeAsync(0)
    const write = input.getMockImplementation()!
    input.mockImplementationOnce(async (params) => {
      const result = await write(params)
      show([rule, '❯\u00a0你'])
      return result
    })
    const sent = chat.send('你好')
    await vi.advanceTimersByTimeAsync(10)
    parsed()
    await vi.advanceTimersByTimeAsync(20)
    expect(input.mock.calls.map(([params]) => params.action)).toEqual(['paste'])
    show(lines('你好'))
    parsed()
    await vi.advanceTimersByTimeAsync(99)
    expect(input.mock.calls.map(([params]) => params.action)).toEqual(['paste'])
    await vi.advanceTimersByTimeAsync(1)
    expect(input.mock.calls.map(([params]) => params.action)).toEqual(['paste', 'submit'])

    const reads = read.mock.calls.length
    emit('term.chatChanged', { termId: 't', sessionId: 'other' })
    await vi.advanceTimersByTimeAsync(50)
    expect(read).toHaveBeenCalledTimes(reads)
    emit('term.activity', { termId: 't' })
    emit('term.chatChanged', { termId: 't', sessionId: 's' })
    await vi.advanceTimersByTimeAsync(50)
    expect(state().delivery).toBe('accepted')
    expect(await sent).toBe(true)
    expect(input).toHaveBeenCalledTimes(2)
    chat.dispose()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })
  it('未确认提交锁住再次发送和切档，迟到的原回执仅通知一次', async () => {
    vi.useFakeTimers()
    const { chat, page, input, show, state } = fixture()
    page.permissionCycle = true
    page.status = { state: 'idle', source: 'hook' }
    const empty = [...lines(), '⏸ manual mode on']
    show(empty)
    await vi.advanceTimersByTimeAsync(0)
    const confirmed = vi.fn()
    const result = chat.send('hello', [], confirmed)
    await vi.advanceTimersByTimeAsync(200)
    const sent = page.submitted
    page.submitted = undefined
    show(empty)
    await vi.advanceTimersByTimeAsync(3300)
    expect(await result).toBe(false)
    expect(state()).toMatchObject({ writable: false, canCyclePermission: false, error: expect.stringContaining('未确认') })
    expect(await chat.send('hello')).toBe(false)
    expect(await chat.setPermissionMode('plan')).toBe(false)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    expect(confirmed).not.toHaveBeenCalled()
    page.submitted = sent
    page.revision = 'hook'
    await vi.advanceTimersByTimeAsync(2600)
    expect(confirmed).toHaveBeenCalledOnce()
    expect(state()).toMatchObject({ writable: true, canCyclePermission: true, error: null })
    chat.dispose()
  })
  it('超时后另一端接管可恢复输入，但不确认原草稿', async () => {
    vi.useFakeTimers()
    const { chat, page, state } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    const confirmed = vi.fn()
    const result = chat.send('hello', [], confirmed)
    await vi.advanceTimersByTimeAsync(200)
    page.submitted = undefined
    await vi.advanceTimersByTimeAsync(3300)
    expect(await result).toBe(false)
    page.revision = 'handover'
    page.submitted = 'other'
    await vi.advanceTimersByTimeAsync(1300)
    expect(state().writable).toBe(true)
    expect(state().error).toContain('未确认')
    expect(confirmed).not.toHaveBeenCalled()
    chat.dispose()
  })
  it('按实际 CLI 图间空格与正文续行校验双图消息', async () => {
    vi.useFakeTimers()
    const { chat, show, input } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    const result = chat.send('my body  one\ntwo', ['/tmp/1.png', '/tmp/2.png'])
    await vi.advanceTimersByTimeAsync(90)
    show(lines('[Image #1] [Image #2] '))
    await vi.advanceTimersByTimeAsync(80)
    show(lines('[Image #1] [Image #2]my body  one\n  two '))
    await vi.advanceTimersByTimeAsync(650)
    expect(await result).toBe(true)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['image', 'image', 'paste', 'submit'])
    chat.dispose()
  })
  it('切回原终端时暂停追读，回到聊天后可核对迟到的回执', async () => {
    vi.useFakeTimers()
    const { chat, page, input, state } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    const confirmed = vi.fn()
    const result = chat.send('hello', [], confirmed)
    await vi.advanceTimersByTimeAsync(200)
    const sent = page.submitted
    page.submitted = undefined
    await vi.advanceTimersByTimeAsync(3300)
    expect(await result).toBe(false)
    chat.setVisible?.(false)
    page.submitted = sent
    page.revision = 'hook'
    await vi.advanceTimersByTimeAsync(2400)
    expect(confirmed).not.toHaveBeenCalled()
    chat.setVisible?.(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(confirmed).toHaveBeenCalledOnce()
    expect(state().error).toBeNull()
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    chat.dispose()
  })
  it('其他客户端的提交不能清除本机草稿', async () => {
    vi.useFakeTimers()
    const { chat, page, state } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    const sent = chat.send('hello')
    await vi.advanceTimersByTimeAsync(200)
    page.submitted = 'someone-else'
    await vi.advanceTimersByTimeAsync(3300)
    expect(await sent).toBe(false)
    expect(state().error).toBeTruthy()
    chat.dispose()
  })
  it('断开后不再补发回车', async () => {
    vi.useFakeTimers()
    const { chat, input } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    const sent = chat.send('hello')
    await vi.advanceTimersByTimeAsync(90)
    chat.dispose()
    await vi.advanceTimersByTimeAsync(300)
    expect(await sent).toBe(false)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste'])
  })
  it('向前翻页不覆盖增量游标，重置后丢弃旧记录', async () => {
    vi.useFakeTimers()
    const { chat, page, older, state, read } = fixture()
    page.entries = [{ id: 'new', kind: 'user', text: 'new' }]
    await vi.advanceTimersByTimeAsync(1200)
    page.entries = []
    older.push({ id: 'old', kind: 'user', text: 'old' })
    await chat.earlier()
    expect(state().items.map((item) => item.id)).toEqual(['old', 'new'])
    page.reset = true
    page.entries = []
    await vi.advanceTimersByTimeAsync(1300)
    expect(read).toHaveBeenLastCalledWith({ termId: 't', sessionId: 's', after: 'end', includeImages: true, quick: true })
    expect(state().items).toEqual([])
    chat.dispose()
  })
})

describe('Claude 终端聊天失败重发', () => {
  it('回车前失败且终端输入框为空时，可从气泡原样重发，成功后清除原草稿', async () => {
    vi.useFakeTimers()
    const { chat, page, input, state } = fixture()
    page.status = { state: 'idle', source: 'hook' }
    await vi.advanceTimersByTimeAsync(0)
    input.mockRejectedValueOnce(new Error('offline'))
    const confirm = vi.fn()
    expect(await chat.send('你好', undefined, confirm)).toBe(false)
    await vi.advanceTimersByTimeAsync(0)
    const failed = state().submission?.item
    expect(failed).toMatchObject({ text: '你好', sendError: 'failed' })
    expect(state().canRetry).toBe(true)
    expect(await chat.retry?.('other')).toBe(false)
    const sent = chat.retry?.(failed!.id)
    await vi.advanceTimersByTimeAsync(1500)
    expect(await sent).toBe(true)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'paste', 'submit'])
    expect(confirm).toHaveBeenCalledOnce()
    expect(state().submission?.item.sendError).toBeUndefined()
    expect(state().canRetry).toBe(false)
    chat.dispose()
  })

  it.each(['读取失败', '读屏为空', '事件流断开'])('点击发送时短暂弱网（%s），保持发送中，恢复后只发送一次', async (reason) => {
    vi.useFakeTimers()
    const { chat, page, input, read, state, show } = fixture()
    page.status = { state: 'idle', source: 'hook' }
    chat.setConnection?.(true, true)
    await vi.advanceTimersByTimeAsync(0)
    const readPage = read.getMockImplementation()!
    if (reason === '读取失败') read.mockRejectedValue(Object.assign(new Error('断网'), { code: 'network' }))
    else show(null)
    const sent = chat.send('你好')
    if (reason !== '读取失败') chat.setConnection?.(true, false)
    if (reason === '事件流断开') chat.setVisible?.(false)
    await vi.advanceTimersByTimeAsync(6000)
    expect(state()).toMatchObject({ sending: true, submission: { item: { text: '你好', pending: true } } })
    expect(state().submission?.item.sendError).toBeUndefined()
    expect(input).not.toHaveBeenCalled()
    read.mockImplementation(readPage)
    show(lines())
    chat.setConnection?.(true, true)
    chat.setVisible?.(true)
    await vi.advanceTimersByTimeAsync(2500)
    expect(await sent).toBe(true)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    chat.dispose()
  })

  it('发送前回读不返回也在 15 秒后释放发送状态，旧响应回来不再粘贴', async () => {
    vi.useFakeTimers()
    const { chat, read, page, input, state } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    let release!: () => void
    read.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve })
      return { ...page }
    })
    const sent = chat.send('你好')
    await vi.advanceTimersByTimeAsync(15_100)
    expect(state()).toMatchObject({ sending: false, error: expect.stringContaining('尚未发出') })
    expect(await sent).toBe(false)
    release()
    await vi.advanceTimersByTimeAsync(2500)
    expect(input).not.toHaveBeenCalled()
    chat.dispose()
  })

  it('一直连不上时限时放弃，说明消息尚未发出，恢复后可重新发送', async () => {
    vi.useFakeTimers()
    const { chat, page, input, read, state } = fixture()
    page.status = { state: 'idle', source: 'hook' }
    await vi.advanceTimersByTimeAsync(0)
    const readPage = read.getMockImplementation()!
    read.mockRejectedValue(new Error('断网'))
    const sent = chat.send('你好')
    await vi.advanceTimersByTimeAsync(17_000)
    expect(await sent).toBe(false)
    expect(state().error).toContain('消息尚未发出')
    expect(state().submission?.item.sendError).toBe('failed')
    expect(input).not.toHaveBeenCalled()
    read.mockImplementation(readPage)
    await vi.advanceTimersByTimeAsync(1300)
    expect(state().canRetry).toBe(true)
    const retried = chat.retry?.(state().submission!.item.id)
    await vi.advanceTimersByTimeAsync(1500)
    expect(await retried).toBe(true)
    chat.dispose()
  })

  it('等待连接时用户离开聊天，立即放弃且恢复后不写入', async () => {
    vi.useFakeTimers()
    const { chat, input, show } = fixture()
    chat.setConnection?.(true, true)
    await vi.advanceTimersByTimeAsync(0)
    const sent = chat.send('你好')
    show(null)
    chat.setConnection?.(true, false)
    chat.setVisible?.(false)
    await vi.advanceTimersByTimeAsync(1000)
    chat.setConnection?.(false, false)
    chat.setConnection?.(true, true)
    show(lines())
    chat.setVisible?.(true)
    await vi.advanceTimersByTimeAsync(2000)
    expect(await sent).toBe(false)
    expect(input).not.toHaveBeenCalled()
    chat.dispose()
  })

  it('粘贴后断线，接回后核对完整回显再写一次回车', async () => {
    vi.useFakeTimers()
    const { chat, page, input, show } = fixture()
    page.status = { state: 'idle', source: 'hook' }
    chat.setConnection?.(true, true)
    await vi.advanceTimersByTimeAsync(0)
    const write = input.getMockImplementation()!
    input.mockImplementationOnce(async (params) => {
      const result = await write(params)
      show(null)
      chat.setConnection?.(true, false)
      chat.setVisible?.(false)
      return result
    })
    const sent = chat.send('你好')
    await vi.advanceTimersByTimeAsync(8000)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste'])
    show(lines('你好'))
    chat.setConnection?.(true, true)
    chat.setVisible?.(true)
    await vi.advanceTimersByTimeAsync(1500)
    expect(await sent).toBe(true)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    chat.dispose()
  })

  it.each(['paste', 'submit'])('%s 的响应丢失时，用同一版本和发送 ID 重发，不另起一次发送', async (lost) => {
    vi.useFakeTimers()
    const { chat, page, input, state } = fixture()
    page.status = { state: 'idle', source: 'hook' }
    await vi.advanceTimersByTimeAsync(0)
    const write = input.getMockImplementation()!
    const results = new Map<string, { revision: string }>()
    input.mockImplementation(async (params) => {
      const done = results.get(params.action)
      // 目标已写入：粘贴返回原结果，回车拒绝重复请求，由回执确认。
      if (done && params.action === 'submit') throw Object.assign(new Error('重复'), { code: 'params' })
      if (done) return done
      const result = await write(params)
      results.set(params.action, result)
      if (params.action === lost) throw Object.assign(new Error('响应丢失'), { code: 'network' })
      return result
    })
    const sent = chat.send('你好')
    await vi.advanceTimersByTimeAsync(2500)
    expect(await sent).toBe(true)
    const calls = input.mock.calls.map(([p]) => p)
    expect(calls.map((p) => p.action)).toEqual(lost === 'paste' ? ['paste', 'paste', 'submit'] : ['paste', 'submit', 'submit'])
    expect(new Set(calls.map((p) => p.sendId)).size).toBe(1)
    const [first, second] = calls.filter((p) => p.action === lost)
    expect(second).toEqual(first)
    expect(state().error).toBeNull()
    chat.dispose()
  })

  it('正文残留在终端输入框且归属已到期时，重新发送先暂存残留内容，不会一直不可用', async () => {
    vi.useFakeTimers()
    const page: TerminalChatReadResult = { revision: '0', entries: [], writable: true, stashPrompt: true,
      status: { state: 'done', source: 'hook' } }
    const stashed = (value = '') => ['● high · /effort · draft stashed', ...lines(value).slice(1)]
    let frame = lines()
    let seq = 8
    let state!: TerminalChatState
    let fail = true
    const input = vi.fn(async (p: TerminalChatInputParams) => {
      expect(p.revision).toBe(page.revision)
      page.revision += '1'
      if (fail) {
        frame = lines('你好')
        throw new Error('目标拒绝')
      }
      if (p.action === 'stashPrompt') { frame = stashed(); seq++ }
      if (p.action === 'paste') frame = stashed(p.text)
      if (p.action === 'submit') { page.submitted = p.sendId; frame = lines('你好') }
      return { revision: page.revision }
    })
    const chat = createTerminalChat({ input, read: async () => ({ ...page }), screenSeq: () => seq }, () => frame,
      next => { state = next }, { termId: 't', sessionId: 's' })
    chat.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(await chat.send('你好')).toBe(false)
    await vi.advanceTimersByTimeAsync(1300)
    expect(state).toMatchObject({ canRetry: true, canStashPrompt: true, submission: { item: { sendError: 'failed' } } })
    fail = false
    const retried = chat.retry?.(state.submission!.item.id)
    await vi.advanceTimersByTimeAsync(3000)
    expect(await retried).toBe(true)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'stashPrompt', 'paste', 'submit'])
    chat.dispose()
  })

  it.each(['原窗口', '重新打开', '另一目标', '终端接管', '原生菜单', '已提交', '点击前改画', '点击后接管'])('粘贴后中断，发送按钮仅能继续同一份完整草稿（%s）', async (scenario) => {
    vi.useFakeTimers()
    const text = '> /branch 没有参数，也没有 /rename。\n按推荐实施'
    const key = 'recover-' + scenario
    const binding = { termId: 't', sessionId: 's' }
    let frame = lines()
    let state!: TerminalChatState
    const page: TerminalChatReadResult = { revision: 'empty', entries: [], writable: true, status: { source: 'hook', state: 'done' } }
    const read = async () => ({ ...page })
    const input = vi.fn(async (p: TerminalChatInputParams) => {
      if (p.action === 'paste') {
        page.writable = false
        frame = lines('> /branch')
        page.revision = 'pasted'
      } else {
        page.submitted = p.sendId
        frame = lines()
        page.revision = 'submitted'
      }
      return { revision: page.revision }
    })
    const open = (scope: string) => {
      const chat = createTerminalChat({ input, read }, () => frame, next => { state = next }, binding, scope)
      chat.start()
      return chat
    }
    let chat = open(key)
    await vi.advanceTimersByTimeAsync(0)
    const sending = chat.send(text)
    await vi.advanceTimersByTimeAsync(6000)
    expect(await sending).toBe(false)
    expect(state.resumeText).toBeUndefined()
    frame = lines('> /branch 没有参数，也没有\n  /rename。\n  按推荐实施')
    if (scenario !== '原窗口') {
      chat.dispose()
      if (scenario === '终端接管') page.revision = 'manual'
      if (scenario === '原生菜单') frame.push('❯ 1. Yes', 'Enter to confirm')
      if (scenario === '已提交') page.submitted = input.mock.calls[0]![0].sendId
      chat = open(scenario === '另一目标' ? 'other' : key)
    }
    await vi.advanceTimersByTimeAsync(1300)
    expect(input).toHaveBeenCalledOnce()
    expect(state.writable).toBe(false)
    // 目标不接受输入时先等它释放，超时后不写入任何内容。
    const refused = async (sent: Promise<boolean>) => {
      await vi.advanceTimersByTimeAsync(state.resumeText === undefined ? 20_000 : 0)
      expect(await sent).toBe(false)
    }
    await refused(chat.send(text + '改'))
    await refused(chat.send(text, ['/tmp/image.png']))
    if (scenario === '原窗口' || scenario === '重新打开') {
      expect(state.resumeText).toBe(text)
      const sent = chat.send(text)
      expect(await chat.send(text)).toBe(false)
      await vi.advanceTimersByTimeAsync(1500)
      expect(await sent).toBe(true)
      expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
      expect(input.mock.calls[1]![0].sendId).toBe(input.mock.calls[0]![0].sendId)
      expect(state.resumeText).toBeUndefined()
    } else if (scenario === '点击前改画' || scenario === '点击后接管') {
      expect(state.resumeText).toBe(text)
      if (scenario === '点击前改画') frame = lines('> /branch 已改变')
      else page.revision = 'manual'
      expect(await chat.send(text)).toBe(false)
      expect(input).toHaveBeenCalledOnce()
    } else {
      expect(state.resumeText).toBeUndefined()
      await refused(chat.send(text))
      expect(input).toHaveBeenCalledOnce()
    }
    chat.dispose()
  })

  it.each([false, true])('迟到的完整回显出现后，仅在版本未变时补按回车（期间有其他输入：%s）', async (touched) => {
    vi.useFakeTimers()
    const { chat, page, input, state, show } = fixture()
    page.status = { state: 'idle', source: 'hook' }
    await vi.advanceTimersByTimeAsync(0)
    input.mockImplementationOnce(async () => {
      // 首次画面缺少可核对的正文，之后才完整重绘。
      show(lines('无法匹配的排版'))
      page.revision += '1'
      return { revision: page.revision }
    })
    const confirm = vi.fn()
    const sending = chat.send('你好', undefined, confirm)
    await vi.advanceTimersByTimeAsync(6000)
    expect(await sending).toBe(false)
    expect(state()).toMatchObject({ writable: false, canRetry: false, error: expect.stringContaining('终端输入未能核对') })
    const id = state().submission!.item.id
    expect(await chat.retry?.(id)).toBe(false)
    show(lines('你好'))
    if (touched) page.revision += 'x'
    await vi.advanceTimersByTimeAsync(1300)
    if (touched) {
      // 在终端输入或 Hook 都会换掉目标版本，输入框内容不再可信。
      expect(state().canRetry).toBe(false)
      expect(await chat.retry?.(id)).toBe(false)
      expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste'])
    } else {
      expect(state().canRetry).toBe(true)
      const sent = chat.retry?.(id)
      await vi.advanceTimersByTimeAsync(1500)
      expect(await sent).toBe(true)
      const calls = input.mock.calls.map(([p]) => p)
      expect(calls.map((p) => p.action)).toEqual(['paste', 'submit'])
      expect(calls[1]?.sendId).toBe(calls[0]?.sendId)
      expect(confirm).toHaveBeenCalledOnce()
      expect(state().error).toBeNull()
    }
    chat.dispose()
  })

  it.each([
    { text: '正文', images: ['/tmp/first.png'], failedAction: 'paste' },
    { text: '', images: ['/tmp/first.png', '/tmp/second.png'], failedAction: 'image' },
  ])('图片已写入但下一步 $failedAction 失败时不提交部分消息', async ({ text, images, failedAction }) => {
    vi.useFakeTimers()
    const { chat, page, input, state } = fixture()
    page.status = { state: 'idle', source: 'hook' }
    await vi.advanceTimersByTimeAsync(0)
    input.mockImplementationOnce(input.getMockImplementation()!)
    input.mockRejectedValueOnce(new Error('未写入终端'))
    const confirm = vi.fn()
    const sending = chat.send(text, images, confirm)
    await vi.advanceTimersByTimeAsync(500)
    expect(await sending).toBe(false)
    expect(state()).toMatchObject({ writable: false, canRetry: false })
    expect(state().submission?.item).toMatchObject({ text, images, sendError: 'failed' })
    expect(await chat.retry?.(state().submission!.item.id)).toBe(false)
    expect(input.mock.calls.map(([params]) => params.action)).toEqual(['image', failedAction])
    expect(confirm).not.toHaveBeenCalled()
    chat.dispose()
  })
})

describe('Claude 终端聊天下一轮排队', () => {
  async function working() {
    vi.useFakeTimers()
    const f = fixture()
    f.page.status = { state: 'working', source: 'hook' }
    f.page.queueTurn = 'current'
    await vi.advanceTimersByTimeAsync(1200)
    return f
  }

  it('首条待发消息在暂时不可写时绑定原轮，重开聊天后逐条自动发送', async () => {
    vi.useFakeTimers()
    let snapshot: TerminalQueueSnapshot = { version: 'v0', items: [], itemDelivery: true, sharedTurn: true }
    let claimed = 0
    const queue: NonNullable<TerminalChatRpc['queue']> = async (p) => {
      expect(p.version).toBe(snapshot.version)
      if (p.action === 'claimItem') claimed = p.index
      const items = p.action === 'replace' ? p.items : p.action === 'complete'
        ? snapshot.items.filter((_, index) => index !== claimed) : snapshot.items
      snapshot = { ...snapshot, version: snapshot.version + '1', items, busy: p.action === 'claimItem',
        turn: 'turn' in p && items.length ? p.turn : undefined }
      return snapshot
    }
    const page: TerminalChatReadResult = { status: { state: 'working', source: 'hook' }, entries: [], after: 'end',
      writable: false, revision: '0', queuePendingTurn: 'original', queue: snapshot }
    const initial = fixture(undefined, page, undefined, queue)
    const attach = (client: typeof initial) => client.read.mockImplementation(async () => ({ ...page, queue: snapshot }))
    attach(initial)
    await vi.advanceTimersByTimeAsync(0)
    expect(await initial.chat.enqueue?.('第一条')).toBe(true)
    expect(await initial.chat.enqueue?.('第二条')).toBe(true)
    expect(snapshot.turn).toBe('original')
    initial.chat.dispose()

    page.queue = snapshot
    const reopened = fixture(undefined, page, undefined, queue)
    attach(reopened)
    const input = reopened.input.getMockImplementation()!
    reopened.input.mockImplementation(async (params) => {
      const result = await input(params)
      if (params.action === 'submit') {
        page.status = { state: 'working', source: 'hook' }
        page.queuePendingTurn = page.queueTurn = page.revision
      }
      return result
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect(reopened.state().queuePaused).toBe(false)
    expect(reopened.input).not.toHaveBeenCalled()
    page.writable = true
    page.status = { state: 'done', source: 'hook' }
    page.queueTurn = 'original'
    page.queuePendingTurn = undefined
    await vi.advanceTimersByTimeAsync(2400)
    expect(reopened.input.mock.calls.filter(([p]) => p.action === 'paste').map(([p]) => p.text)).toEqual(['第一条'])
    expect(snapshot.items.map(({ text }) => text)).toEqual(['第二条'])
    expect(snapshot.turn).toBe(page.queueTurn)
    page.status = { state: 'done', source: 'hook' }
    page.queuePendingTurn = undefined
    await vi.advanceTimersByTimeAsync(2400)
    expect(reopened.input.mock.calls.filter(([p]) => p.action === 'paste').map(([p]) => p.text)).toEqual(['第一条', '第二条'])
    expect(snapshot.items).toEqual([])
    reopened.chat.dispose()
  })

  it.each([
    { background: true, sent: true },
    { background: false, sent: false },
  ])('聊天隐藏后可后台代发=$background：原轮结束时排队消息照常发送', async ({ background, sent }) => {
    const { chat, page, input, state } = await working()
    expect(chat.enqueue?.('切走后也要发')).toBe(true)
    chat.setVisible?.(false, background)
    await vi.advanceTimersByTimeAsync(600)
    page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(6000)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(sent ? ['paste', 'submit'] : [])
    expect(state().queued).toEqual(sent ? [] : ['切走后也要发'])
    // 回到聊天后原轮未变，未代发的消息接着自动发送。
    chat.setVisible?.(true)
    await vi.advanceTimersByTimeAsync(3000)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    chat.dispose()
  })

  it('后台代发途中切回聊天不打断本次提交，失去写入能力才放弃', async () => {
    const { chat, page, input, state } = await working()
    expect(chat.enqueue?.('继续写')).toBe(true)
    chat.setVisible?.(false, true)
    page.status = { state: 'done', source: 'hook' }
    let pasted = false
    const original = input.getMockImplementation()!
    input.mockImplementation(async (params) => {
      if (params.action === 'paste') {
        pasted = true
        chat.setVisible?.(true)
      }
      return original(params)
    })
    await vi.advanceTimersByTimeAsync(6000)
    expect(pasted).toBe(true)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    expect(state().queued).toEqual([])
    chat.dispose()
  })

  it('后台空闲的聊天不为每次输出回读，只在收到可代发的排队通知时补读', async () => {
    vi.useFakeTimers()
    let emit: ((name: string, payload: unknown) => void) | undefined
    const { chat, page, read } = fixture((listener) => { emit = listener; return () => { emit = undefined } })
    page.status = { state: 'working', source: 'hook' }
    page.chatEvents = true
    await vi.advanceTimersByTimeAsync(0)
    chat.setVisible?.(false, true)
    await vi.advanceTimersByTimeAsync(10_000)
    const reads = read.mock.calls.length
    emit?.('term.chatChanged', { termId: 't', sessionId: 's' })
    emit?.('term.activity', { termId: 't', busy: true })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(read.mock.calls.length).toBe(reads)
    emit?.('term.activity', { termId: 't', busy: false, chatQueue: { sessionId: 's', items: 1, scheduled: true } })
    await vi.advanceTimersByTimeAsync(100)
    expect(read.mock.calls.length).toBe(reads + 1)
    chat.dispose()
  })

  it('仅显式排队的文本可合并，取回的消息不发，原轮结束后只提交一次', async () => {
    const { chat, page, input, state } = await working()
    expect(chat.enqueue?.(' /permissions')).toBe(false)
    expect(chat.enqueue?.('!command')).toBe(false)
    expect(chat.enqueue?.('第一句')).toBe(true)
    expect(chat.enqueue?.('撤回')).toBe(true)
    expect(chat.enqueue?.('第二句')).toBe(true)
    chat.removeQueued?.(1)
    await vi.advanceTimersByTimeAsync(900)
    expect(input).not.toHaveBeenCalled()
    page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(3000)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    expect(input.mock.calls[0]?.[0].text).toBe('第一句\n\n第二句')
    expect(state().queued).toEqual([])
    chat.dispose()
  })

  it.each([true, false])('接回技能队列时重新核对技能，仍可用=%s', async (available) => {
    vi.useFakeTimers()
    const text = '/commit-push all 打包'
    const skills = [{ name: 'commit-push', scope: 'user', description: '打包' }] as const
    const next = { text: '下一条普通消息', images: [] }
    const page: TerminalChatReadResult = { revision: '0', entries: [], after: 'end', writable: true,
      status: { state: 'working', source: 'hook' }, queueTurn: 'current' }
    let snapshot: TerminalQueueSnapshot = { version: 'v0', items: [], sharedTurn: true, itemDelivery: true, skillDelivery: true }
    const queue = vi.fn<NonNullable<TerminalChatRpc['queue']>>(async (p) => {
      expect(p.version).toBe(snapshot.version)
      if (p.action === 'claimItem') expect(p.index).toBe(0)
      snapshot = { ...snapshot, version: snapshot.version + '1', busy: p.action === 'claimItem',
        items: p.action === 'replace' ? p.items : p.action === 'complete' ? snapshot.items.slice(1) : snapshot.items,
        turn: p.action === 'claimItem' ? snapshot.turn : 'turn' in p ? p.turn : undefined }
      return snapshot
    })
    const attach = (provided: boolean) => {
      const client = fixture(undefined, page, undefined, queue)
      client.read.mockImplementation(async (params) => ({ ...page, queue: snapshot,
        skills: params?.includeSkills && provided ? [...skills] : undefined }))
      return client
    }
    const original = attach(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(await original.chat.enqueue?.(text)).toBe(false)
    await original.chat.loadSkills?.()
    expect(await original.chat.enqueue?.('/unknown')).toBe(false)
    expect(await original.chat.enqueue?.(text, ['/tmp/image.png'])).toBe(false)
    expect(await original.chat.enqueue?.(text)).toBe(true)
    expect(await original.chat.enqueue?.(next.text)).toBe(true)
    original.chat.dispose()

    const reopened = attach(available)
    await vi.advanceTimersByTimeAsync(900)
    expect(reopened.state().skills).toBeUndefined()
    expect(reopened.input).not.toHaveBeenCalled()
    page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(5000)
    expect(reopened.read).toHaveBeenCalledWith(expect.objectContaining({ includeSkills: true }))
    if (available) {
      expect(reopened.input.mock.calls.map(([p]) => p.action)).toEqual(['skill', 'submit'])
      expect(reopened.input.mock.calls[0]?.[0].text).toBe(text)
      expect(snapshot.items).toEqual([next])
    } else {
      expect(reopened.input).not.toHaveBeenCalled()
      expect(snapshot.items).toEqual([{ text, images: [] }, next])
      expect(reopened.state().error).toContain('技能已不可用')
    }
    expect(reopened.state().queuePaused).toBe(true)
    reopened.chat.dispose()
  })

  it('排队的技能发出后，后面的消息跟随技能这一轮，结束后继续自动发送', async () => {
    vi.useFakeTimers()
    const skills = [{ name: 'review', scope: 'user', description: '' }] as const
    const page: TerminalChatReadResult = { revision: '0', entries: [], after: 'end', writable: true,
      status: { state: 'working', source: 'hook' }, queueTurn: 'current' }
    let snapshot: TerminalQueueSnapshot = { version: 'v0', items: [], sharedTurn: true, itemDelivery: true, skillDelivery: true }
    const client = fixture(undefined, page, undefined, async (p) => {
      expect(p.version).toBe(snapshot.version)
      snapshot = { ...snapshot, version: snapshot.version + '1', busy: p.action === 'claimItem',
        items: p.action === 'replace' ? p.items : p.action === 'complete' ? snapshot.items.slice(1) : snapshot.items,
        turn: p.action === 'claimItem' ? snapshot.turn : 'turn' in p ? p.turn : undefined }
      return snapshot
    })
    client.read.mockImplementation(async (params) => ({ ...page, queue: snapshot, skills: params?.includeSkills ? [...skills] : undefined }))
    const write = client.input.getMockImplementation()!
    client.input.mockImplementation(async (params) => {
      const result = await write(params)
      // 技能没有提交 Hook，目标在写出回车时新建标识，开始运行前只用于排队。
      if (params.action === 'submit' && page.queueTurn === 'current') Object.assign(page, { queueTurn: undefined, queuePendingTurn: 'skill' })
      return result
    })
    await vi.advanceTimersByTimeAsync(900)
    await client.chat.loadSkills?.()
    expect(await client.chat.enqueue?.('/review')).toBe(true)
    expect(await client.chat.enqueue?.('技能之后')).toBe(true)
    page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(3000)
    expect(client.input.mock.calls.map(([p]) => p.action)).toEqual(['skill', 'submit'])
    expect(client.state()).toMatchObject({ queued: ['技能之后'], queuePaused: false })
    Object.assign(page, { status: { state: 'working', source: 'hook' }, queueTurn: 'skill', queuePendingTurn: undefined })
    await vi.advanceTimersByTimeAsync(3000)
    expect(client.input).toHaveBeenCalledTimes(2)
    page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(5000)
    expect(client.input.mock.calls.slice(2).map(([p]) => [p.action, p.text])).toEqual([['paste', '技能之后'], ['submit', undefined]])
    expect(client.state().queued).toEqual([])
    client.chat.dispose()
  })

  it.each([true, false])('运行中排队压缩，压缩期间挂起后面的消息，成功=%s', async (succeeded) => {
    vi.useFakeTimers()
    const page: TerminalChatReadResult = { revision: '0', entries: [], after: 'end', writable: true,
      status: { state: 'working', source: 'hook' }, queueTurn: 'current' }
    let snapshot: TerminalQueueSnapshot = { version: 'v0', items: [], sharedTurn: true, itemDelivery: true, compactDelivery: true }
    const client = fixture(undefined, page, undefined, async (p) => {
      expect(p.version).toBe(snapshot.version)
      snapshot = { ...snapshot, version: snapshot.version + '1', busy: p.action === 'claimItem',
        items: p.action === 'replace' ? p.items : p.action === 'complete' ? snapshot.items.slice(1) : snapshot.items,
        turn: p.action === 'claimItem' ? snapshot.turn : 'turn' in p ? p.turn : undefined }
      return snapshot
    })
    client.read.mockImplementation(async () => ({ ...page, queue: snapshot }))
    const write = client.input.getMockImplementation()!
    client.input.mockImplementation(async (params) => {
      const result = await write(params)
      // 目标写出压缩命令后收回可发送标识，只保留原轮。
      if (params.action === 'submit' && page.queueTurn) Object.assign(page, { queueTurn: undefined, queuePendingTurn: 'current' })
      return result
    })
    await vi.advanceTimersByTimeAsync(900)
    expect(terminalCompactAction(client.state(), true)).toEqual({ willQueue: true, blocked: null })
    expect(await client.chat.enqueue?.('/compact')).toBe(true)
    expect(terminalCompactAction(client.state(), true).blocked).toBe('压缩已在排队')
    expect(await client.chat.enqueue?.('压缩后继续')).toBe(true)
    page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(3000)
    page.status = { state: 'working', source: 'hook' }
    await vi.advanceTimersByTimeAsync(3000)
    expect(client.input.mock.calls.map(([p]) => [p.action, p.text])).toEqual([['command', '/compact'], ['submit', undefined]])
    expect(client.state().queued).toEqual(['压缩后继续'])
    expect(client.state().queuePaused).toBeFalsy()
    Object.assign(page, { status: { state: 'done', source: 'hook' }, queuePendingTurn: undefined, queueTurn: succeeded ? 'current' : undefined })
    await vi.advanceTimersByTimeAsync(5000)
    expect(client.input.mock.calls.slice(2).map(([p]) => p.text)).toEqual(succeeded ? ['压缩后继续', undefined] : [])
    expect(client.state().queued).toEqual(succeeded ? [] : ['压缩后继续'])
    if (!succeeded) expect(client.state().queuePaused).toBe(true)
    client.chat.dispose()
  })

  it.each([true, false])('恢复的会话空闲时手动压缩，压缩期间排队的消息在完成后发送，成功=%s', async (succeeded) => {
    vi.useFakeTimers()
    // 恢复后没有结束过的主轮，压缩前后 Hook 状态都是空闲，标识由目标在写出压缩时给出。
    const page: TerminalChatReadResult = { revision: '0', entries: [], after: 'end', writable: true,
      status: { state: 'working', source: 'hook' }, queuePendingTurn: 'compact' }
    let snapshot: TerminalQueueSnapshot = { version: 'v0', items: [], sharedTurn: true, itemDelivery: true, compactDelivery: true }
    const client = fixture(undefined, page, undefined, async (p) => {
      snapshot = { ...snapshot, version: snapshot.version + '1', busy: p.action === 'claimItem',
        items: p.action === 'replace' ? p.items : p.action === 'complete' ? snapshot.items.slice(1) : snapshot.items,
        turn: p.action === 'claimItem' ? snapshot.turn : 'turn' in p ? p.turn : undefined }
      return snapshot
    })
    client.read.mockImplementation(async () => ({ ...page, queue: snapshot }))
    await vi.advanceTimersByTimeAsync(900)
    expect(await client.chat.enqueue?.('压缩后继续')).toBe(true)
    await vi.advanceTimersByTimeAsync(3000)
    expect(client.state().queuePaused).toBeFalsy()
    expect(client.input).not.toHaveBeenCalled()
    Object.assign(page, { status: { state: 'idle', source: 'hook' }, queuePendingTurn: undefined, queueTurn: succeeded ? 'compact' : undefined })
    await vi.advanceTimersByTimeAsync(5000)
    expect(client.input.mock.calls.map(([p]) => [p.action, p.text])).toEqual(succeeded ? [['paste', '压缩后继续'], ['submit', undefined]] : [])
    expect(client.state().queued).toEqual(succeeded ? [] : ['压缩后继续'])
    if (!succeeded) expect(client.state().queuePaused).toBe(true)
    client.chat.dispose()
  })

  it('运行时读屏暂不可用也能排队图片，原轮结束后等完整画面再发送', async () => {
    const { chat, page, input, state, show } = await working()
    show(null)
    await vi.advanceTimersByTimeAsync(600)
    expect(state().canQueue).toBe(true)
    expect(chat.enqueue?.('截图补充', ['/tmp/image.png'])).toBe(true)
    expect(state().queuePaused).toBe(false)
    page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(1500)
    expect(state().queuePaused).toBe(false)
    expect(input).not.toHaveBeenCalled()
    show(lines())
    await vi.advanceTimersByTimeAsync(4000)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['image', 'paste', 'submit'])
    expect(state().queueItems).toEqual([])
    chat.dispose()
  })

  it('可能有新一轮但无法绑定原轮时仍可排队，补入暂停队列不会自动发送', async () => {
    const { chat, page, input, state } = await working()
    page.queueTurn = undefined
    await vi.advanceTimersByTimeAsync(600)
    expect(chat.enqueue?.('截图', ['/tmp/image.png'])).toBe(true)
    expect(state().queuePaused).toBe(true)
    expect(await chat.sendQueue?.()).toBe(false)
    page.queueTurn = 'later-turn'
    await vi.advanceTimersByTimeAsync(650)
    expect(chat.enqueue?.('再补一句')).toBe(true)
    expect(state().queuePaused).toBe(true)
    page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(2700)
    expect(input).not.toHaveBeenCalled()
    const sent = chat.sendQueue?.()
    await vi.advanceTimersByTimeAsync(1500)
    expect(await sent).toBe(true)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['image', 'paste', 'submit'])
    chat.dispose()
  })

  it('终端留有草稿使队列暂停时，立即发送先暂存草稿再发出', async () => {
    vi.useFakeTimers()
    const page: TerminalChatReadResult = { revision: '0', entries: [], after: 'end', writable: true, stashPrompt: true,
      status: { state: 'working', source: 'hook' }, queueTurn: 'turn' }
    const stashed = (value = '') => ['● high · /effort · draft stashed', ...lines(value).slice(1)]
    let frame = lines()
    let seq = 8
    let state!: TerminalChatState
    const input = vi.fn(async (p: TerminalChatInputParams) => {
      expect(p.revision).toBe(page.revision)
      page.revision += '1'
      if (p.action === 'stashPrompt') { frame = stashed(); seq++ }
      if (p.action === 'paste') frame = stashed(p.text)
      if (p.action === 'submit') { page.submitted = p.sendId; frame = lines('终端草稿') }
      return { revision: page.revision }
    })
    const chat = createTerminalChat({ input, read: async () => ({ ...page }), screenSeq: () => seq }, () => frame,
      next => { state = next }, { termId: 't', sessionId: 's' })
    chat.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(chat.enqueue?.('排队的消息')).toBe(true)
    frame = lines('终端草稿')
    page.status = { state: 'done', source: 'hook' }
    // 用户在终端里输入过，目标已收回原轮标识，不能自动代发。
    page.queueTurn = undefined
    await vi.advanceTimersByTimeAsync(3000)
    expect(state).toMatchObject({ queuePaused: true, writable: false, canStashPrompt: true })
    expect(input).not.toHaveBeenCalled()
    const sent = chat.sendQueue?.()
    await vi.advanceTimersByTimeAsync(3000)
    expect(await sent).toBe(true)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['stashPrompt', 'paste', 'submit'])
    expect(state.queueItems).toEqual([])
    chat.dispose()
  })

  it.each(['已发送', '未发送过', '用户刚输入', '带图片'])('自动排队只清除与已发消息一致的旧文字：%s', async (scenario) => {
    vi.useFakeTimers()
    const old = '之前发过的消息'
    const page: TerminalChatReadResult = { revision: '0', after: 'end', writable: true, stashPrompt: true,
      ...(scenario === '用户刚输入' ? {} : { clearSentPrompt: true as const }),
      entries: [{ kind: 'user', id: 'u1', text: scenario === '未发送过' ? old + '，但不同' : old,
        ...(scenario === '带图片' ? { imageCount: 1 } : {}) }, { kind: 'assistant', id: 'a1', text: '好' }],
      status: { state: 'working', source: 'hook' }, queueTurn: 'turn' }
    const stashed = (value = '') => ['● high · /effort · draft stashed', ...lines(value).slice(1)]
    let frame = lines(old)
    let seq = 8
    const cleared = scenario === '已发送'
    const input = vi.fn(async (p: TerminalChatInputParams) => {
      page.revision += '1'
      page.queueTurn = undefined
      if (p.action === 'stashPrompt') { frame = stashed(); seq++ }
      if (p.action === 'clearSentPrompt') { expect(p.screenSeq).toBe(seq); frame = lines(); seq++ }
      if (p.action === 'paste') frame = cleared ? lines(p.text) : stashed(p.text)
      if (p.action === 'submit') {
        page.submitted = p.sendId
        page.status = { state: 'working', source: 'hook' }
        frame = lines(cleared ? '' : old)
      }
      return { revision: page.revision }
    })
    const chat = createTerminalChat({ input, read: async () => ({ ...page }), screenSeq: () => seq }, () => frame,
      () => {}, { termId: 't', sessionId: 's' })
    chat.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(chat.enqueue?.('排队的消息')).toBe(true)
    page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(6000)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual([cleared ? 'clearSentPrompt' : 'stashPrompt', 'paste', 'submit'])
    expect(claudePrompt(frame)).toBe(cleared ? '' : old)
    chat.dispose()
  })

  it('终端输入框留有旧消息时，排队消息自动暂存草稿并逐条发送', async () => {
    vi.useFakeTimers()
    const page: TerminalChatReadResult = { revision: '0', entries: [], after: 'end', writable: true, stashPrompt: true,
      status: { state: 'working', source: 'hook' }, queueTurn: 'turn' }
    const stashed = (value = '') => ['● high · /effort · draft stashed', ...lines(value).slice(1)]
    let frame = lines('之前发过的消息')
    let seq = 8
    let state!: TerminalChatState
    const input = vi.fn(async (p: TerminalChatInputParams) => {
      expect(p.revision).toBe(page.revision)
      page.revision += '1'
      page.queueTurn = undefined
      if (p.action === 'stashPrompt') { frame = stashed(); seq++ }
      if (p.action === 'paste') frame = stashed(p.text)
      if (p.action === 'submit') {
        page.submitted = p.sendId
        page.queueTurn = 'turn-' + p.sendId
        page.status = { state: 'working', source: 'hook' }
        frame = lines('之前发过的消息')
        seq++
      }
      return { revision: page.revision }
    })
    const chat = createTerminalChat({ input, read: async () => ({ ...page }), screenSeq: () => seq }, () => frame,
      next => { state = next }, { termId: 't', sessionId: 's' })
    chat.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(chat.enqueue?.('排队的消息')).toBe(true)
    page.status = { state: 'done', source: 'hook' }
    // 刚结束时可能只是重绘残留，先等画面稳定。
    await vi.advanceTimersByTimeAsync(1000)
    expect(input).not.toHaveBeenCalled()
    expect(state.queuePaused).toBeFalsy()
    await vi.advanceTimersByTimeAsync(5000)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['stashPrompt', 'paste', 'submit'])
    expect(input.mock.calls[1]![0].text).toBe('排队的消息')
    expect(state).toMatchObject({ queueItems: [], queuePaused: false })
    // 草稿由 CLI 恢复，下一轮的排队消息照样发送。
    expect(claudePrompt(frame)).toBe('之前发过的消息')
    expect(chat.enqueue?.('第二条')).toBe(true)
    page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(6000)
    expect(input.mock.calls.slice(3).map(([p]) => p.action)).toEqual(['stashPrompt', 'paste', 'submit'])
    expect(state.queueItems).toEqual([])
    chat.dispose()
  })

  it.each(['审批', '回合收尾'])('%s期间目标收回排队标识只挂起，原标识恢复后照常发送', async (reason) => {
    const { chat, page, state, input } = await working()
    expect(chat.enqueue?.('待发送')).toBe(true)
    page.queueTurn = undefined
    if (reason === '审批') page.status = { state: 'blocked', source: 'hook', kind: 'permission' }
    await vi.advanceTimersByTimeAsync(1200)
    expect(state().queuePaused).toBeFalsy()
    if (reason === '审批') {
      page.status = { state: 'working', source: 'hook' }
      await vi.advanceTimersByTimeAsync(1200)
      expect(state().queuePaused).toBeFalsy()
    }
    page.status = { state: 'done', source: 'hook' }
    page.queueTurn = 'current'
    await vi.advanceTimersByTimeAsync(3000)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    expect(state().queued).toEqual([])
    chat.dispose()
  })

  it('原终端接管后目标不再恢复标识，本轮结束时暂停且不补发', async () => {
    const { chat, page, state, input } = await working()
    expect(chat.enqueue?.('待发送')).toBe(true)
    page.queueTurn = undefined
    await vi.advanceTimersByTimeAsync(800)
    page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(2400)
    expect(state()).toMatchObject({ queued: ['待发送'], queuePaused: true })
    expect(input).not.toHaveBeenCalled()
    chat.dispose()
  })

  it.each(['断线', '切视图'])('%s只挂起，回来时原轮未变照常发送一次', async (reason) => {
    const { chat, page, state, read, input } = await working()
    expect(chat.enqueue?.('待发送')).toBe(true)
    if (reason === '断线') read.mockRejectedValueOnce(new Error('offline'))
    if (reason === '切视图') chat.setVisible?.(false)
    await vi.advanceTimersByTimeAsync(800)
    expect(state().queuePaused).toBeFalsy()
    page.status = { state: 'done', source: 'hook' }
    if (reason === '切视图') {
      await vi.advanceTimersByTimeAsync(2400)
      expect(input).not.toHaveBeenCalled()
      chat.setVisible?.(true)
    }
    await vi.advanceTimersByTimeAsync(2400)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    expect(state()).toMatchObject({ queued: [], queuePaused: false })
    chat.dispose()
  })

  it('离开期间在终端输入，目标换掉排队标识，回来后暂停且不补发', async () => {
    const { chat, page, state, input } = await working()
    expect(chat.enqueue?.('待发送')).toBe(true)
    chat.setVisible?.(false)
    page.queueTurn = undefined
    page.status = { state: 'done', source: 'hook' }
    chat.setVisible?.(true)
    await vi.advanceTimersByTimeAsync(2400)
    expect(state()).toMatchObject({ queued: ['待发送'], queuePaused: true })
    expect(input).not.toHaveBeenCalled()
    chat.dispose()
  })

  it('回合收尾时读屏迟迟未就绪，自动发送放弃后不暂停、不留失败气泡，画面恢复后原轮重发一次', async () => {
    const { chat, page, state, read, input, show } = await working()
    expect(chat.enqueue?.('第一句')).toBe(true)
    expect(chat.enqueue?.('第二句')).toBe(true)
    const original = read.getMockImplementation()!
    let hide = true
    read.mockImplementation(async (...args) => {
      // 自动发送开始后的首次回读时 xterm 正忙于重绘。
      if (state().sending && hide) {
        hide = false
        show(null)
      }
      return original(...args)
    })
    page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(3000)
    expect(hide).toBe(false)
    expect(input).not.toHaveBeenCalled()
    expect(state()).toMatchObject({ queued: ['第一句', '第二句'], error: null })
    expect(state().queuePaused).toBeFalsy()
    expect(state().items.some((item) => item.kind === 'user' && item.sendError)).toBe(false)
    show(lines())
    await vi.advanceTimersByTimeAsync(3000)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    expect(input.mock.calls[0]?.[0].text).toBe('第一句\n\n第二句')
    expect(state()).toMatchObject({ queued: [], error: null })
    chat.dispose()
  })

  it('收尾阶段多次未能开始写入时不转为暂停，画面稳定后自动发送一次', async () => {
    const { chat, page, state, read, input, show } = await working()
    expect(chat.enqueue?.('待发送')).toBe(true)
    const original = read.getMockImplementation()!
    let failures = 0
    read.mockImplementation(async (...args) => {
      // 每次自动发送的首次回读都遇到重绘，随后画面恢复，前后共五次。
      if (state().sending && failures < 5) {
        failures++
        show(null)
        setTimeout(() => show(lines()), 50)
      }
      return original(...args)
    })
    page.status = { state: 'done', source: 'hook' }
    for (let i = 0; i < 60 && state().queued?.length !== 0; i++) {
      await vi.advanceTimersByTimeAsync(1000)
      expect(state().queuePaused).toBeFalsy()
    }
    expect(failures).toBe(5)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    expect(state()).toMatchObject({ queued: [], error: null })
    chat.dispose()
  })

  it('历史游标失效只挂起，排队标识未变时照常发送', async () => {
    const { chat, page, state, input } = await working()
    expect(chat.enqueue?.('待发送')).toBe(true)
    page.reset = true
    page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(1300)
    expect(state().queuePaused).toBeFalsy()
    expect(input).not.toHaveBeenCalled()
    page.reset = undefined
    await vi.advanceTimersByTimeAsync(3000)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    expect(state().queued).toEqual([])
    chat.dispose()
  })

  it('排队消息已写回车但未确认时只留在队列待核对，聊天里不再重复显示气泡', async () => {
    const { chat, page, state, input } = await working()
    expect(chat.enqueue?.('待发送')).toBe(true)
    const normal = input.getMockImplementation()!
    input.mockImplementation(async (params) => {
      const result = await normal(params)
      if (params.action === 'submit') page.submitted = undefined
      return result
    })
    page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(9000)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    expect(state()).toMatchObject({ queued: ['待发送'], queueUnverified: true, submission: undefined })
    chat.dispose()
  })

  it('排队消息已写入终端却未能核对时暂停，失败内容只留在队列', async () => {
    const { chat, page, state, input, show } = await working()
    expect(chat.enqueue?.('待发送')).toBe(true)
    input.mockImplementationOnce(async () => {
      // 粘贴已写入但画面没有对应回显；目标随之收回排队标识。
      page.queueTurn = undefined
      page.revision += '1'
      show(lines('别的内容'))
      return { revision: page.revision }
    })
    page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(9000)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste'])
    expect(state()).toMatchObject({ queued: ['待发送'], queuePaused: true, error: expect.stringContaining('终端输入未能核对') })
    expect(state().items.some((item) => item.kind === 'user' && item.pending)).toBe(false)
    chat.dispose()
  })

  it.each(['输入框未画完', '残留文字'])('回合收尾时%s只挂起，画面恢复后按顺序自动发送', async (reason) => {
    const { chat, page, state, input, show } = await working()
    expect(chat.enqueue?.('待发送')).toBe(true)
    page.status = { state: 'done', source: 'hook' }
    // 画面可读，但底部边框尚未画出，或灰显建议还没画完。
    show(reason === '输入框未画完' ? lines().slice(0, 3) : lines('继续'))
    await vi.advanceTimersByTimeAsync(800)
    expect(state().queuePaused).toBeFalsy()
    expect(input).not.toHaveBeenCalled()
    show(lines())
    await vi.advanceTimersByTimeAsync(3000)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    expect(state()).toMatchObject({ queued: [], queuePaused: false })
    chat.dispose()
  })

  it.each(['换轮', '推断完成', '提示符非空'])('%s后暂停，恢复正常也不补发', async (reason) => {
    const { chat, page, state, input, show } = await working()
    expect(chat.enqueue?.('待发送')).toBe(true)
    if (reason === '换轮') page.queueTurn = 'other'
    if (reason === '推断完成') page.status = { state: 'done', source: 'output' }
    if (reason === '提示符非空') {
      page.status = { state: 'done', source: 'hook' }
      show(lines('draft'))
    }
    // 目标不支持暂存时，草稿持续留在输入框里才暂停，短暂的重绘残留不算。
    await vi.advanceTimersByTimeAsync(reason === '提示符非空' ? 4000 : 800)
    expect(state().queuePaused).toBe(true)
    page.status = { state: 'done', source: 'hook' }
    page.queueTurn = 'current'
    show(lines())
    await vi.advanceTimersByTimeAsync(2400)
    expect(state()).toMatchObject({ queued: ['待发送'], queuePaused: true })
    expect(input).not.toHaveBeenCalled()
    chat.removeQueued?.(0)
    expect(state().queued).toEqual([])
    chat.dispose()
  })
})

describe('Claude 临时面板', () => {
  it('首次发送前没有转录也可查看用量，其他终端输入会清除面板', async () => {
    vi.useFakeTimers()
    const f = fixture()
    f.page.unavailable = true
    f.page.status = { state: 'idle', source: 'hook' }
    await vi.advanceTimersByTimeAsync(0)
    const sent = f.chat.send('/usage')
    await vi.advanceTimersByTimeAsync(200)
    expect(await sent).toBe(true)
    f.show(['Settings Usage', 'Current session', '██ 31% used', 'Esc to close'])
    await vi.advanceTimersByTimeAsync(150)
    expect(f.state().panel?.text).toContain('31% used')
    f.page.revision = 'takeover'
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().panel).toBeUndefined()
    f.chat.dispose()
  })

  it('重新执行 /context 时，旧的统计内容不能作为新结果显示', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const context = (value: number) => ['Context usage', 'Messages: ' + value + 'k tokens', ...lines()]
    f.show(context(20))
    await vi.advanceTimersByTimeAsync(0)
    const sent = f.chat.send('/context')
    await vi.advanceTimersByTimeAsync(200)
    expect(await sent).toBe(true)
    f.show(context(20))
    await vi.advanceTimersByTimeAsync(150)
    expect(f.state().panel).toBeUndefined()
    f.show(context(21))
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().panel?.text).toContain('21k')
    f.chat.dispose()
  })
})

it('慢连接先收到用量画面时等待新版本回读，不用提交前的版本取消面板', async () => {
  vi.useFakeTimers()
  const f = fixture()
  await vi.advanceTimersByTimeAsync(0)
  const sent = f.chat.send('/usage')
  await vi.advanceTimersByTimeAsync(100)
  f.read.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 500))
    return { ...f.page }
  })
  await vi.advanceTimersByTimeAsync(100)
  expect(await sent).toBe(true)
  f.show(['Settings Usage', 'Current session', '██ 36% used', 'Esc to close'])
  await vi.advanceTimersByTimeAsync(150)
  expect(f.state().panel).toBeUndefined()
  await vi.advanceTimersByTimeAsync(500)
  expect(f.state().panel?.text).toContain('36% used')
  f.chat.dispose()
})

it('只在空闲且目标支持时打开原终端回退菜单，不代选历史位置和恢复范围', async () => {
  vi.useFakeTimers()
  const { chat, page, input, state } = fixture()
  page.entries = [{ id: 'ask', kind: 'user', text: '问题' }, { id: 'stopped', kind: 'interruption' }]
  page.status = { source: 'hook', state: 'idle' }
  await vi.advanceTimersByTimeAsync(1200)
  expect(state().history?.interruptedUserId).toBe('ask')
  expect(await chat.send('/rewind')).toBe(false)
  page.entries = []
  page.rewindPicker = true
  await vi.advanceTimersByTimeAsync(1200)
  expect(state().rewindPicker).toBe(true)
  expect(await chat.send('/rewind 2')).toBe(false)
  expect(input).not.toHaveBeenCalled()
  const result = chat.send('/rewind')
  await vi.advanceTimersByTimeAsync(1200)
  expect(await result).toBe(true)
  expect(input.mock.calls.map(([p]) => [p.action, p.text])).toEqual([['command', '/rewind'], ['submit', undefined]])
  chat.dispose()
})

it('临时提问只对支持的空闲目标开放，关闭前复核同一面板与发送身份，正文不进主对话', async () => {
  vi.useFakeTimers()
  const { chat, page, input, state, show } = fixture()
  const command = '/btw 结果？'
  await vi.advanceTimersByTimeAsync(0)
  expect(terminalCommandOptions(state()).some(({ name }) => name === 'btw')).toBe(false)
  expect(await chat.send(command)).toBe(false)
  page.status = { source: 'hook', state: 'done' }
  page.sideQuestion = true
  await vi.advanceTimersByTimeAsync(1300)
  expect(terminalCommandOptions(state()).some(({ name }) => name === 'btw')).toBe(true)
  const sent = chat.send(command)
  await vi.advanceTimersByTimeAsync(300)
  expect(await sent).toBe(true)
  const panel = [rule, '  ' + command, '    42', '  esc to close']
  show(panel)
  await vi.advanceTimersByTimeAsync(1300)
  expect(state()).toMatchObject({ panel: { kind: 'sideQuestion', text: '结果？\n\n42' }, items: [], notice: null, writable: false })
  show(lines())
  await chat.closeSideQuestion!()
  expect(input).toHaveBeenCalledTimes(2)
  show(panel)
  await chat.closeSideQuestion!()
  expect(input.mock.calls.map(([call]) => call.action)).toEqual(['command', 'submit', 'cancelPicker'])
  expect(input.mock.calls[2]![0].sendId).toBe(input.mock.calls[0]![0].sendId)
  expect(state().panel).toBeUndefined()
  chat.dispose()
})

it('续接时 Hook 确认 CLI 空闲后，上次未完成的命令不再显示运行中；仅凭输出推断的空闲不作数', async () => {
  vi.useFakeTimers()
  const { chat, page, state } = fixture()
  const status = () => state().items.find((item) => item.kind === 'command')?.status
  page.entries = [{ id: 'ask', kind: 'user', text: '问题' }, { id: 'run', kind: 'tool', toolId: 'sh', name: 'Bash', command: 'pytest' }]
  page.status = { source: 'output', state: 'idle' }
  await vi.advanceTimersByTimeAsync(3000)
  expect(status()).toBe('inProgress')
  page.entries = []
  page.status = { source: 'hook', state: 'working' }
  await vi.advanceTimersByTimeAsync(3000)
  expect(status()).toBe('inProgress')
  page.status = { source: 'hook', state: 'idle' }
  await vi.advanceTimersByTimeAsync(3000)
  expect(status()).toBe('interrupted')
  chat.dispose()
})

it('只有最近的模型来自切换回执时标记 modelSwitched', async () => {
  vi.useFakeTimers()
  const { chat, page, state } = fixture()
  page.launchModel = 'sonnet'
  await vi.advanceTimersByTimeAsync(3000)
  expect(state()).toMatchObject({ launchModel: 'sonnet', modelSwitched: false })
  page.launchModel = undefined
  page.model = 'Opus 5.5'
  page.entries = [{ id: 'm', kind: 'modelSwitch', model: 'Opus 5.5' }]
  await vi.advanceTimersByTimeAsync(3000)
  expect(state()).toMatchObject({ model: 'Opus 5.5', modelSwitched: true })
  page.model = 'claude-opus-5-5'
  page.entries = [{ id: 'a', kind: 'assistant', text: '好', model: 'claude-opus-5-5' }]
  await vi.advanceTimersByTimeAsync(3000)
  expect(state().modelSwitched).toBe(false)
  chat.dispose()
})

describe('窄屏折行的图文粘贴', () => {
  const images = ['/tmp/1.png', '/tmp/2.png']
  const text = '修复红框问题\n附图编号：\n1. [a.png]\n2. [b.png]'
  const pasted = '[Image #1] [Image #2] [Pasted text #3\n  +4 lines]'

  function open(key?: string) {
    vi.useFakeTimers()
    const page: TerminalChatReadResult = { revision: '0', entries: [], after: 'a', writable: true, deliveryCheck: true,
      status: { state: 'done', source: 'hook' } }
    let frame = lines()
    let state!: TerminalChatState
    const echo = { final: pasted, stuck: false }
    const input = vi.fn(async (p: TerminalChatInputParams) => {
      expect(p.revision).toBe(page.revision)
      page.revision += '1'
      page.writable = false
      if (p.action === 'image') frame = lines(claudePrompt(frame) ? '[Image #1] [Image #2]' : '[Image #1]')
      if (p.action === 'paste') frame = lines(echo.stuck ? '[Image #1] [Image #2]' : echo.final)
      if (p.action === 'submit') {
        frame = lines()
        page.submitted = p.sendId
        page.after = 'b'
        page.entries = [{ kind: 'user', id: 'sent', text: '[Image #1] [Image #2]\n' + text, imageCount: 2 }]
      }
      return { revision: page.revision }
    })
    const create = () => {
      const chat = createTerminalChat({ input, read: async () => ({ ...page }) }, () => frame, (next) => { state = next },
        { termId: 't', sessionId: 's' }, key)
      chat.start()
      return chat
    }
    return { page, input, echo, create, state: () => state, show: (next: string[]) => { frame = next } }
  }

  it.each([
    ['占位符内折行', pasted],
    ['末张图片随正文折到下一行', '[Image #1] [Image\n  #2] [Pasted text #3 +4 lines]'],
  ])('%s仍能核对回显并发送', async (_name, final) => {
    const f = open()
    f.echo.final = final
    const chat = f.create()
    await vi.advanceTimersByTimeAsync(0)
    const sent = chat.send(text, images)
    await vi.advanceTimersByTimeAsync(3000)
    expect(await sent).toBe(true)
    expect(f.input.mock.calls.map(([p]) => p.action)).toEqual(['image', 'image', 'paste', 'submit'])
    chat.dispose()
  })

  it.each(['气泡', '输入框'])('发送途中退出对话，重新打开后可从%s补按回车并清除原稿', async (from) => {
    const f = open('leave-' + from)
    f.echo.stuck = true
    let chat = f.create()
    await vi.advanceTimersByTimeAsync(0)
    const confirm = vi.fn()
    const sending = chat.send(text, images, confirm)
    await vi.advanceTimersByTimeAsync(1000)
    chat.dispose()
    await vi.advanceTimersByTimeAsync(1000)
    expect(await sending).toBe(false)
    f.show(lines(pasted))
    chat = f.create()
    await vi.advanceTimersByTimeAsync(1300)
    expect(f.state()).toMatchObject({ canRetry: true, resumeText: text, resumeImages: images, submission: { item: { sendError: 'failed' } } })
    expect(await chat.send(text, images.slice(1))).toBe(false)
    const sent = from === '气泡' ? chat.retry!(f.state().submission!.item.id) : chat.send(text, images)
    await vi.advanceTimersByTimeAsync(1500)
    expect(await sent).toBe(true)
    expect(f.input.mock.calls.map(([p]) => p.action)).toEqual(['image', 'image', 'paste', 'submit'])
    // 输入框发出的草稿由调用方按返回值清除，气泡重发须清除原发送放回的草稿。
    expect(confirm).toHaveBeenCalledTimes(from === '气泡' ? 1 : 0)
    chat.dispose()
  })

  it.each(['同一条', '别的提问'])('失败后在终端发出%s', async (kind) => {
    const f = open()
    f.echo.stuck = true
    const chat = f.create()
    await vi.advanceTimersByTimeAsync(0)
    const confirm = vi.fn()
    const sending = chat.send(text, images, confirm)
    await vi.advanceTimersByTimeAsync(21_000)
    expect(await sending).toBe(false)
    const id = f.state().submission!.item.id
    // 已开始运行但转录未到，还分不清是不是这条消息。
    Object.assign(f.page, { revision: 'manual', writable: true, queueTurn: 'turn', status: { state: 'working', source: 'hook' } })
    f.show(lines())
    await vi.advanceTimersByTimeAsync(2600)
    expect(f.state()).toMatchObject({ working: true, canRetry: false })
    f.page.after = 'b'
    f.page.entries = [kind === '同一条' ? { kind: 'user', id: 'manual', text: '[Image #1] [Image #2]\n' + text, imageCount: 2 }
      : { kind: 'user', id: 'manual', text: '另一个问题' }]
    await vi.advanceTimersByTimeAsync(2600)
    if (kind === '别的提问') {
      expect(f.state().canRetry).toBe(true)
      expect(confirm).not.toHaveBeenCalled()
      expect(await chat.retry!(id)).toBe(true)
      expect(f.state().queueItems).toEqual([{ text, images }])
    }
    expect(f.state()).toMatchObject({ submission: undefined, error: null, canRetry: false })
    expect(confirm).toHaveBeenCalledOnce()
    expect(f.input.mock.calls.some(([p]) => p.action === 'submit')).toBe(false)
    chat.dispose()
  })
})

describe('停止终端聊天里的后台任务', () => {
  const top = '▔'.repeat(60)
  const footer = '  x to stop · enter to view · esc to close'
  /** 按 CLI 的实际表现模拟面板：新任务在前，只有一项时直接进入详情，停止后写入结束通知。 */
  function tasks(commands: string[], { shown = (command: string) => command, rejectStop = 0, lag = 0, absent = false } = {}) {
    const entries = commands.flatMap((command, index): TerminalChatReadResult['entries'] => [
      { id: `call-${index}`, kind: 'tool', toolId: `tool-${index}`, name: 'Bash', command },
      { id: `result-${index}`, kind: 'toolResult', toolId: `tool-${index}`, text: '已启动', backgroundTask: { id: `task-${index}`, startedAt: index + 1 } },
    ])
    const page: TerminalChatReadResult = { entries, after: 'end', before: 'first', writable: true, revision: '0', stopTask: true,
      status: { state: 'idle', source: 'hook' } }
    const running = commands.map((command, index) => ({ id: `task-${index}`, command })).reverse()
    let view: 'prompt' | 'typed' | 'list' | 'detail' = 'prompt'
    let cursor = 0
    let seq = 1
    const keys: string[] = []
    const stopped: string[] = []
    let draft = ''
    const draw = () => view === 'prompt' ? lines(draft) : view === 'typed' ? lines('/tasks')
      : view === 'list' ? [top, '  Background', `  ${running.length} shells`, '',
        ...running.map(({ command }, index) => `  ${index === cursor ? '❯' : ' '} ● ${command.slice(0, 20)}${command.length > 20 ? '…' : ''}   running`),
        `  ${cursor === running.length ? '❯' : ' '}   Earlier in this session (0)`, '', footer]
      : [top, '  Run', '  shell', '', '  Status:   running', '  Runtime:  2s', `  Command:  ${shown(running[cursor]!.command)}`, '', '  Output', '', footer]
    const input = vi.fn(async (params: TerminalChatInputParams) => {
      const { action } = params
      if (action.startsWith('task')) {
        if (action === 'taskStop' && rejectStop-- > 0) { seq += 1; throw Object.assign(new Error('旧画面'), { code: 'term_chat_rejected' }) }
        expect(params.screenSeq).toBe(seq)
        keys.push(action)
      }
      if (action === 'command') view = 'typed'
      if (action === 'submit') { page.submitted = params.sendId; view = absent ? 'prompt' : running.length === 1 ? 'detail' : 'list'; cursor = 0 }
      if (action === 'taskDown') cursor += 1
      if (action === 'taskOpen') view = 'detail'
      if (action === 'taskClose') view = 'prompt'
      if (action === 'taskStop') {
        const [task] = running.splice(cursor, 1)
        stopped.push(task!.id)
        page.taskEnds = [...page.taskEnds ?? [], { id: task!.id, status: 'stopped' }]
        view = running.length ? 'list' : 'prompt'
      }
      if (lag) setTimeout(() => { frame = draw(); seq += 1 }, lag)
      else seq += 1
      page.revision += '1'
      return { revision: page.revision }
    })
    let state!: TerminalChatState
    let frame = draw()
    const chat = createTerminalChat({ input, read: async () => ({ ...page }), screenSeq: () => seq }, () => lag ? frame : draw(), (next) => { state = next },
      { termId: 't', sessionId: 's' })
    chat.start()
    return { chat, page, keys, stopped, state: () => state, type: (text: string) => { draft = text } }
  }
  const finish = async (result: Promise<boolean>) => {
    let value: boolean | undefined
    void result.then((next) => { value = next })
    for (let i = 0; i < 400 && value === undefined; i++) await vi.advanceTimersByTimeAsync(50)
    return value
  }

  it('只有一项时在详情核对后停止，旧帧被拒绝后重新核对', async () => {
    vi.useFakeTimers()
    const { chat, keys, stopped, state } = tasks(['pnpm dev'], { rejectStop: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(state()).toMatchObject({ canStopTask: true, backgroundTasks: [{ id: 'task-0' }] })
    expect(await finish(chat.stopTask!('task-0'))).toBe(true)
    expect(keys).toEqual(['taskStop'])
    expect(stopped).toEqual(['task-0'])
    expect(state()).toMatchObject({ error: null })
    expect(state().backgroundTasks).toBeUndefined()
    chat.dispose()
  })

  it('每步按键 5 秒后才有反应时继续等待，只停止一次', async () => {
    vi.useFakeTimers()
    const { chat, keys, state } = tasks(['pnpm dev'], { lag: 5000 })
    await vi.advanceTimersByTimeAsync(0)
    expect(await finish(chat.stopTask!('task-0'))).toBe(true)
    expect(keys).toEqual(['taskStop'])
    expect(state()).toMatchObject({ error: null })
    chat.dispose()
  })

  it('命令已执行但面板没有出现时按原时限提示，不等满慢速时限', async () => {
    vi.useFakeTimers()
    const { chat, keys, state } = tasks(['pnpm dev'], { absent: true })
    await vi.advanceTimersByTimeAsync(0)
    const result = chat.stopTask!('task-0')
    await vi.advanceTimersByTimeAsync(8000)
    expect(await result).toBe(false)
    expect(keys).toEqual([])
    expect(state().error).toContain('/tasks')
    chat.dispose()
  })

  it('命令相同或截断后相同时按启动顺序找到用户选中的一项，停止后收起面板', async () => {
    vi.useFakeTimers()
    const long = 'pnpm --filter @qn/desktop'
    const { chat, keys, stopped, state } = tasks([`${long} dev`, `${long} test`, 'pnpm dev', `${long} dev`])
    await vi.advanceTimersByTimeAsync(0)
    expect(await finish(chat.stopTask!('task-0'))).toBe(true)
    expect(stopped).toEqual(['task-0'])
    expect(keys).toEqual(['taskDown', 'taskDown', 'taskDown', 'taskOpen', 'taskStop', 'taskClose'])
    expect(state().backgroundTasks?.map(({ id }) => id)).toEqual(['task-1', 'task-2', 'task-3'])
    chat.dispose()
  })

  it.each([
    ['命令不符', () => 'rm other'],
    ['截断后无法区分', () => 'pnpm --filter…'],
  ])('详情%s时不停止任何任务，收起面板并提示', async (_, shown) => {
    vi.useFakeTimers()
    const { chat, keys, stopped, state } = tasks(['pnpm --filter a dev', 'pnpm --filter b dev'], { shown })
    await vi.advanceTimersByTimeAsync(0)
    expect(await finish(chat.stopTask!('task-1'))).toBe(false)
    expect(stopped).toEqual([])
    expect(keys).toEqual(['taskOpen', 'taskClose'])
    expect(state().error).toContain('/tasks')
    chat.dispose()
  })

  it('工作中、输入框有内容或旧版目标不开放停止', async () => {
    vi.useFakeTimers()
    const { chat, page, keys, state, type } = tasks(['pnpm dev'])
    await vi.advanceTimersByTimeAsync(0)
    for (const change of [() => { page.status = { state: 'working', source: 'hook' } }, () => type('别动我的草稿')]) {
      expect(state().canStopTask).toBe(true)
      change()
      await vi.advanceTimersByTimeAsync(4000)
      expect(state().canStopTask).toBeFalsy()
      expect(await finish(chat.stopTask!('task-0'))).toBe(false)
      page.status = { state: 'idle', source: 'hook' }
      type('')
      await vi.advanceTimersByTimeAsync(4000)
    }
    page.status = { state: 'idle', source: 'hook' }
    delete page.stopTask
    await vi.advanceTimersByTimeAsync(4000)
    expect(state().canStopTask).toBeFalsy()
    expect(keys).toEqual([])
    chat.dispose()
  })
})

describe('刚发出就停止，CLI 把消息退回输入框', () => {
  /** 按 CLI 2.1.356 的实际表现：退回时不写中断记录；Ctrl+C 清空后底栏约 0.8 秒显示退出提示。 */
  function returned(draft: string, entry: { text: string; imageCount?: number }, extra: Partial<TerminalChatReadResult> = {}) {
    const page: TerminalChatReadResult = { revision: '0', after: 'end', writable: true, stashPrompt: true, clearSentPrompt: true,
      deliveryCheck: true, modelIds: true, permissionCycle: true, rewindPicker: true, rewindTo: true, model: 'claude-sonnet-5-6',
      entries: [{ id: 'a0', kind: 'assistant', text: '之前的回复' }, { id: 'u1', kind: 'user', ...entry }],
      status: { state: 'idle', source: 'hook' }, ...extra }
    let prompt = draft
    let clearedAt = 0
    let mode = 0
    let seq = 8
    const modes = ['⏵⏵ auto mode on (shift+tab to cycle)', '⏸ manual mode on']
    const draw = () => ['❯ old', rule, '❯\u00a0' + prompt, rule,
      Date.now() - clearedAt < 800 ? '  ctrl+c again to exit' : '  ' + modes[mode]]
    const input = vi.fn(async (p: TerminalChatInputParams) => {
      expect(p.revision).toBe(page.revision)
      if (p.action === 'clearSentPrompt') { expect(p.screenSeq).toBe(seq); prompt = ''; clearedAt = Date.now() }
      if (p.action === 'command' || p.action === 'paste') prompt += p.text
      if (p.action === 'cyclePermission') mode = 1
      if (p.action === 'submit') {
        if (!prompt.startsWith('/')) {
          page.submitted = p.sendId
          page.entries = [{ id: 'u2', kind: 'user', text: prompt }]
          page.after = 'u2'
        }
        prompt = ''
      }
      seq++
      page.revision += '1'
      return { revision: page.revision }
    })
    let state!: TerminalChatState
    const chat = createTerminalChat({ input, screenSeq: () => seq,
      read: async ({ after }) => after === page.after ? { ...page, entries: [] } : { ...page } },
    draw, (next) => { state = next }, { termId: 't', sessionId: 's' })
    chat.start()
    return { chat, page, state: () => state, calls: () => input.mock.calls.map(([p]) => p.action), prompt: () => prompt }
  }
  const image = { text: '[Image #1]', imageCount: 1 }

  it.each([
    ['纯图片', '[Image #1]', image],
    ['带正文', '[Image #2] 继续', { text: '[Image #2] 继续', imageCount: 1 }],
    ['纯文本', '继续', { text: '继续' }],
  ])('%s：说明已停止，切换模型前自动清除，不必去终端处理', async (_, draft, entry) => {
    vi.useFakeTimers()
    const f = returned(draft, entry)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.state()).toMatchObject({ writable: true, canCyclePermission: true, notice: expect.stringContaining('刚发出就已停止') })
    expect(f.calls()).toEqual([])
    const sent = f.chat.send('/model claude-opus-5-6')
    await vi.advanceTimersByTimeAsync(3000)
    expect(await sent).toBe(true)
    expect(f.calls()).toEqual(['clearSentPrompt', 'command', 'submit'])
    expect(f.state()).toMatchObject({ error: null, notice: null })
    f.chat.dispose()
  })

  it('切换权限等退出提示消失、档位重新画出后才按键', async () => {
    vi.useFakeTimers()
    const f = returned('[Image #1]', image)
    await vi.advanceTimersByTimeAsync(0)
    const switched = f.chat.setPermissionMode('default')
    await vi.advanceTimersByTimeAsync(500)
    expect(f.calls()).toEqual(['clearSentPrompt'])
    await vi.advanceTimersByTimeAsync(3000)
    expect(await switched).toBe(true)
    expect(f.calls()).toEqual(['clearSentPrompt', 'cyclePermission'])
    expect(f.state()).toMatchObject({ permissionMode: 'default', error: null })
    f.chat.dispose()
  })

  it.each(['发送新消息', '编辑重发', '切换模型后编辑重发'])('%s时清除退回的图片，不再暂存，也不打开回退菜单', async (scenario) => {
    vi.useFakeTimers()
    const f = returned('[Image #1]', image)
    await vi.advanceTimersByTimeAsync(0)
    if (scenario.startsWith('切换')) {
      void f.chat.send('/model claude-opus-5-6')
      await vi.advanceTimersByTimeAsync(3000)
    }
    const before = f.calls().length
    const sent = scenario === '发送新消息' ? f.chat.send('新消息') : f.chat.resend!('u1', '新消息')
    await vi.advanceTimersByTimeAsync(4000)
    expect(await sent).toBe(true)
    expect(f.calls().slice(before)).toEqual([...(before ? [] : ['clearSentPrompt']), 'paste', 'submit'])
    expect(f.prompt()).toBe('')
    f.chat.dispose()
  })

  it.each([
    ['编号不同的图片', '[Image #2]', image, {}],
    ['正文改过', '[Image #1] 改过', image, {}],
    ['用户在终端打过字', '[Image #1]', image, { clearSentPrompt: undefined }],
  ])('%s仍是用户的草稿，不清除，命令和切换权限须先处理', async (_, draft, entry, extra) => {
    vi.useFakeTimers()
    const f = returned(draft, entry, extra)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.state()).toMatchObject({ writable: false, canCyclePermission: false, canStashPrompt: true, notice: null })
    expect(await f.chat.send('/model claude-opus-5-6')).toBe(false)
    expect(await f.chat.setPermissionMode('default')).toBe(false)
    expect(f.calls()).toEqual([])
    f.chat.dispose()
  })
})

describe('编辑终端聊天的历史消息', () => {
  const border = '▔'.repeat(60)
  /** 按 CLI 2.1.354 的实际表现模拟回退菜单：恢复后把原文退回输入框，新提问写入后才在记录里标出回退点。 */
  function rewinding(texts: string[], { options = ['Restore code and conversation', 'Restore conversation', 'Never mind'],
    message = (text: string) => text, listed = texts, reject = 0, detailAfter = 0 } = {}) {
    let opened = 0
    const entries = texts.flatMap((text, index): TerminalChatReadResult['entries'] => [
      { id: `u${index}`, kind: 'user', text }, { id: `a${index}`, kind: 'assistant', text: `回复 ${index}` }])
    const page: TerminalChatReadResult = { entries, after: 'end', writable: true, revision: '0', rewindPicker: true, rewindTo: true,
      stashPrompt: true, deliveryCheck: true, status: { state: 'idle', source: 'hook' } }
    let live = [...listed]
    let view: 'prompt' | 'list' | 'confirm' = 'prompt'
    let draft = ''
    let cursor = 0
    let option = 0
    let seq = 1
    const keys: string[] = []
    const draw = () => view === 'prompt' ? lines(draft) : view === 'list'
      ? [border, '  Rewind', '', '  Restore the code and/or conversation to the point before…', '',
        ...live.flatMap((text, index) => [`  ${index === cursor ? '❯' : ' '} ${text}`,
          ...(Date.now() - opened >= detailAfter ? ['    No code changes'] : []), '']),
        `  ${cursor === live.length ? '❯' : ' '} (current)`, '', '  ↑/↓ to navigate · enter to continue · esc to cancel']
      : [border, '  Rewind', '', '  Restore to the point before you sent this message:', '', `  │ ${message(live[cursor]!)}`, '  │ (31s ago)', '',
        ...options.map((text, index) => `  ${index === option ? '❯' : ' '} ${index + 1}. ${text}`), '', '  enter to confirm · esc to go back']
    const input = vi.fn(async (params: TerminalChatInputParams) => {
      const { action } = params
      expect(params.revision).toBe(page.revision)
      if (action.startsWith('rewind')) {
        if (reject-- > 0) { seq += 1; throw Object.assign(new Error('旧画面'), { code: 'params' }) }
        expect(params.screenSeq).toBe(seq)
        keys.push(action)
      }
      if (action === 'command' || action === 'paste') draft += params.text
      if (action === 'submit') {
        keys.push(`submit ${draft}`)
        if (draft === '/rewind') { view = 'list'; cursor = live.length; opened = Date.now() } else {
          page.submitted = params.sendId
          page.entries = [{ id: 'edited', kind: 'user', text: draft }]
          page.after = 'edited'
          page.rewindFrom = `u${live.length}`
          live.push(draft)
        }
        draft = ''
      }
      if (action === 'rewindUp') cursor = Math.max(0, cursor - 1)
      if (action === 'rewindOpen') { view = 'confirm'; option = 0 }
      if (action === 'rewindDown') option += 1
      if (action === 'rewindRestore') { keys.push(options[option]!); draft = live[cursor]!; live = live.slice(0, cursor); view = 'prompt' }
      if (action === 'rewindClear') draft = ''
      if (action === 'rewindClose') view = view === 'confirm' ? 'list' : 'prompt'
      seq += 1
      page.revision += '1'
      return { revision: page.revision }
    })
    let state!: TerminalChatState
    const chat = createTerminalChat({ input, screenSeq: () => seq,
      read: async ({ after }) => after === page.after ? { ...page, entries: [], rewindFrom: undefined } : { ...page } },
    draw, (next) => { state = next }, { termId: 't', sessionId: 's' })
    chat.start()
    return { chat, page, keys, state: () => state, texts: () => state.items.flatMap((item) => 'text' in item ? [item.text] : []),
      relist: (next: string[]) => { live = next } }
  }
  const finish = async (result: Promise<boolean>) => {
    let value: boolean | undefined
    void result.then((next) => { value = next })
    for (let i = 0; i < 600 && value === undefined; i++) await vi.advanceTimersByTimeAsync(50)
    return value
  }

  it('退回到这条消息之前，只恢复对话，再发送新正文并撤下旧的一轮', async () => {
    vi.useFakeTimers()
    const f = rewinding(['甲', '拉取代码 /commit-push all 打包', '丙'], { reject: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(f.state().canRewindTo).toBe(true)
    expect(await finish(f.chat.resend!('u1', '改后'))).toBe(true)
    expect(f.keys).toEqual(['submit /rewind', 'rewindUp', 'rewindUp', 'rewindOpen', 'rewindDown', 'rewindRestore', 'Restore conversation',
      'rewindClear', 'submit 改后'])
    await vi.advanceTimersByTimeAsync(4000)
    expect(f.texts()).toEqual(['甲', '回复 0', '改后'])
    expect(f.state().error).toBeNull()
    f.chat.dispose()
  })

  it('首轮已有回复时，原生回退只恢复对话，重发后移除首轮旧内容', async () => {
    vi.useFakeTimers()
    const f = rewinding(['原问题'])
    await vi.advanceTimersByTimeAsync(0)
    expect(await finish(f.chat.resend!('u0', '修改后的问题'))).toBe(true)
    expect(f.keys).toEqual(['submit /rewind', 'rewindUp', 'rewindOpen', 'rewindDown', 'rewindRestore',
      'Restore conversation', 'rewindClear', 'submit 修改后的问题'])
    await vi.advanceTimersByTimeAsync(4000)
    expect(f.texts()).toEqual(['修改后的问题'])
    f.chat.dispose()
  })

  it('列表先画出、文件改动说明稍后补上时照常选中', async () => {
    vi.useFakeTimers()
    const f = rewinding(['甲', '乙'], { detailAfter: 120 })
    await vi.advanceTimersByTimeAsync(0)
    expect(await finish(f.chat.resend!('u1', '改后'))).toBe(true)
    expect(f.keys.slice(0, 3)).toEqual(['submit /rewind', 'rewindUp', 'rewindOpen'])
    f.chat.dispose()
  })

  it.each([
    ['菜单里没有这条消息', { listed: ['甲', '丁'] }, ['rewindUp', 'rewindUp', 'rewindClose']],
    ['确认页正文不符', { message: () => '别的消息' }, ['rewindUp', 'rewindOpen', 'rewindClose', 'rewindClose']],
    ['只能连代码一起恢复', { options: ['Restore code and conversation', 'Never mind'] }, ['rewindUp', 'rewindOpen', 'rewindClose', 'rewindClose']],
  ])('%s时收起菜单并提示，不恢复也不发送', async (_, options, keys) => {
    vi.useFakeTimers()
    const f = rewinding(['甲', '乙'], options)
    await vi.advanceTimersByTimeAsync(0)
    expect(await finish(f.chat.resend!('u1', '改后'))).toBe(false)
    expect(f.keys).toEqual(['submit /rewind', ...keys])
    expect(f.state().error).toContain('对话没有变化')
    expect(f.texts()).toEqual(['甲', '回复 0', '乙', '回复 1'])
    f.chat.dispose()
  })

  it('对话已退回过时直接发送；输入框有内容或旧版目标不开放', async () => {
    vi.useFakeTimers()
    const f = rewinding(['甲', '乙'], { listed: ['甲'] })
    await vi.advanceTimersByTimeAsync(0)
    expect(await finish(f.chat.resend!('u1', '改后'))).toBe(true)
    expect(f.keys).toEqual(['submit /rewind', 'rewindUp', 'rewindClose', 'submit 改后'])
    f.chat.dispose()
    const old = rewinding(['甲'])
    delete old.page.rewindTo
    await vi.advanceTimersByTimeAsync(4000)
    expect(old.state().canRewindTo).toBe(false)
    expect(await finish(old.chat.resend!('u0', '改后'))).toBe(false)
    expect(old.keys).toEqual([])
    old.chat.dispose()
  })
})

describe('输入框到终端延迟较大', () => {
  /** 按键写入 PTY 后，过 lag 毫秒 CLI 才处理并画出；每次请求往返 rtt 毫秒。目标在 CLI 收下回车前不可写。 */
  function slow({ lag = 0, rtt = 0, draft = '' }: { lag?: number; rtt?: number; draft?: string }) {
    vi.useFakeTimers()
    const page: TerminalChatReadResult = { revision: '0', entries: [], after: 'a', writable: true, deliveryCheck: true, stashPrompt: true,
      status: { state: 'done', source: 'hook' } }
    const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
    let frame = lines(draft)
    let seq = 1
    let body = ''
    let state!: TerminalChatState
    const cli = { onEnter: undefined as (() => void) | undefined }
    const show = (next: string[]) => { frame = next; seq++ }
    const input = vi.fn(async (p: TerminalChatInputParams) => {
      await wait(rtt / 2)
      expect(p.revision).toBe(page.revision)
      page.revision += '1'
      page.writable = false
      if (p.action === 'stashPrompt') {
        page.writable = true
        setTimeout(() => show(['● high · /effort · draft stashed', ...lines().slice(1)]), lag)
      }
      if (p.action === 'paste') {
        body = p.text!
        setTimeout(() => show(lines(body)), lag)
      }
      if (p.action === 'submit') setTimeout(() => {
        if (cli.onEnter) return cli.onEnter()
        show(lines())
        Object.assign(page, { revision: 'hook', writable: true, submitted: p.sendId, after: 'b', status: { state: 'working', source: 'hook' },
          entries: [{ kind: 'user', id: 'sent', text: body }] })
      }, lag)
      const revision = page.revision
      await wait(rtt / 2)
      return { revision }
    })
    const read = async () => {
      await wait(rtt / 2)
      const result = { ...page }
      await wait(rtt / 2)
      return result
    }
    const chat = createTerminalChat({ input, read, screenSeq: () => seq }, () => frame, (next) => { state = next }, { termId: 't', sessionId: 's' })
    chat.start()
    return { chat, cli, page, show, state: () => state, actions: () => input.mock.calls.map(([p]) => p.action) }
  }

  it.each<[string, Parameters<typeof slow>[0]]>([
    ['CLI 4 秒后才处理', { lag: 4000 }],
    ['CLI 9 秒后才处理', { lag: 9000 }],
    ['请求往返 4 秒', { rtt: 4000 }],
    ['往返和处理都慢', { lag: 4000, rtt: 3000 }],
    ['终端留有草稿', { lag: 5000, draft: '终端草稿' }],
  ])('%s时保持发送中，只写入一次并确认送达', async (_name, options) => {
    const f = slow(options)
    await vi.advanceTimersByTimeAsync(5000)
    const sent = f.chat.send('你好')
    await vi.advanceTimersByTimeAsync(3500)
    expect(f.state()).toMatchObject({ sending: true, error: null })
    await vi.advanceTimersByTimeAsync(45_000)
    expect(await sent).toBe(true)
    expect(f.actions()).toEqual([...(options.draft ? ['stashPrompt'] : []), 'paste', 'submit'])
    expect(f.state()).toMatchObject({ sending: false, error: null, submission: undefined })
    f.chat.dispose()
  })

  it('回车写出后可停止等待，不再写入，迟到的回执仍确认送达', async () => {
    const f = slow({ lag: 3000 })
    await vi.advanceTimersByTimeAsync(100)
    const confirmed = vi.fn()
    const sent = f.chat.send('你好', [], confirmed)
    await vi.advanceTimersByTimeAsync(3800)
    expect(f.actions()).toEqual(['paste', 'submit'])
    expect(f.state().slowSend).toBeFalsy()
    await vi.advanceTimersByTimeAsync(300)
    expect(f.state()).toMatchObject({ sending: true, slowSend: true })
    f.chat.stopWaiting?.()
    await vi.advanceTimersByTimeAsync(300)
    expect(await sent).toBe(false)
    expect(f.state()).toMatchObject({ sending: false, slowSend: undefined, writable: false, submission: { item: { sendError: 'unconfirmed' } } })
    expect(f.state().error).toContain('已停止等待，尚未确认')
    // 目标仍在等回执，此时不能再发一次。
    expect(await f.chat.send('你好')).toBe(false)
    await vi.advanceTimersByTimeAsync(5000)
    expect(confirmed).toHaveBeenCalledOnce()
    expect(f.actions()).toEqual(['paste', 'submit'])
    expect(f.state()).toMatchObject({ error: null, submission: undefined, working: true })
    f.chat.dispose()
  })

  it.each([['回显未到', { lag: 9000 }], ['请求未返回', { rtt: 30_000 }]] as const)('%s时停止等待立即放弃，之后不写回车', async (reason, options) => {
    const f = slow(options)
    await vi.advanceTimersByTimeAsync(reason === '请求未返回' ? 31_000 : 100)
    const sent = f.chat.send('你好')
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.state().slowSend).toBe(true)
    f.chat.stopWaiting?.()
    await vi.advanceTimersByTimeAsync(100)
    expect(await sent).toBe(false)
    expect(f.state()).toMatchObject({ sending: false, submission: { item: { sendError: 'failed' } } })
    expect(f.state().error).toContain(reason === '请求未返回' ? '消息尚未发出' : '消息没有提交')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.actions()).not.toContain('submit')
    f.chat.dispose()
  })

  it('排队消息代发时停止等待，转为暂停，不自动再发一次', async () => {
    const f = slow({ lag: 20_000 })
    Object.assign(f.page, { queueTurn: 'turn', status: { state: 'working', source: 'hook' } })
    await vi.advanceTimersByTimeAsync(1000)
    expect(await f.chat.enqueue?.('排队')).toBe(true)
    f.page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(6000)
    expect(f.actions()).toEqual(['paste'])
    expect(f.state()).toMatchObject({ sending: true, slowSend: true })
    f.chat.stopWaiting?.()
    await vi.advanceTimersByTimeAsync(100)
    expect(f.state()).toMatchObject({ sending: false, queuePaused: true, queueItems: [{ text: '排队', images: [] }] })
    // 目标归属到期后重新可写，原轮标识仍在。
    f.show(lines())
    Object.assign(f.page, { revision: 'released', writable: true })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(f.actions()).toEqual(['paste'])
    f.chat.dispose()
  })

  it('回车没有提交、输入框内容已变时仍及时提示，不等满慢速时限', async () => {
    const f = slow({})
    await vi.advanceTimersByTimeAsync(100)
    f.cli.onEnter = () => f.show(lines('你好\n  第二行'))
    const sent = f.chat.send('你好')
    await vi.advanceTimersByTimeAsync(4500)
    expect(await sent).toBe(false)
    expect(f.state().error).toContain('未确认')
    f.chat.dispose()
  })

  it('CLI 始终没有反应时最终停止等待并保留草稿，不重复写回车', async () => {
    const f = slow({})
    await vi.advanceTimersByTimeAsync(100)
    f.cli.onEnter = () => {}
    const sent = f.chat.send('你好')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(f.state().sending).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await sent).toBe(false)
    expect(f.state().submission?.item.sendError).toBe('unconfirmed')
    expect(f.actions()).toEqual(['paste', 'submit'])
    f.chat.dispose()
  })
})
