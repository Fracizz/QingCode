import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TerminalChatReadResult, TerminalChatInputParams } from '../../protocol/src/terminalChat'
import { claudePrompt, createTerminalChat, terminalCommandNotice, terminalModelChoices, type TerminalChatState } from './terminalChat'
import type { ModelOption } from './modelSelection'
import { terminalPermissionFooter, terminalPermissionMode } from './terminalPermissions'

const rule = '─'.repeat(50)
const lines = (value = '') => ['❯ old', rule, '❯\u00a0' + value, rule, ' ? for shortcuts']

function fixture(subscribe?: (listener: (name: string, payload: unknown) => void) => () => void) {
  const page: TerminalChatReadResult = { entries: [], after: 'end', before: 'first', writable: true, revision: '0' }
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
  const read = vi.fn(async () => ({ ...page }))
  const chat = createTerminalChat({ input, read, subscribe }, () => screen, (s) => { state = s }, { termId: 't', sessionId: 's' })
  chat.start()
  return { chat, page, read, input, state: () => state, show: (next: string[] | null) => { screen = next } }
}

afterEach(() => vi.useRealTimers())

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

it('终端按需刷新技能，提交前再检查一次，禁止未知命令、贴图、认证及跨行技能参数', async () => {
  vi.useFakeTimers()
  const { chat, page, input, state, read } = fixture()
  await vi.advanceTimersByTimeAsync(0)
  page.status = { source: 'hook', state: 'idle' }
  page.skills = [{ name: 'qn-package', description: '打包', scope: 'repo' }, { name: 'login', description: '', scope: 'user' }]
  expect(await chat.send('/qn-package')).toBe(false)
  await chat.loadSkills?.()
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ includeSkills: true }))
  expect(state().skills).toEqual(page.skills)
  for (const value of ['/unknown', '/login', '/qn-package\n/unknown', '/qn-package /login']) {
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

describe('Claude 终端投递核对', () => {
  const user = { kind: 'user', id: 'new', text: '继续' } as const
  async function setup() {
    vi.useFakeTimers()
    const f = fixture()
    f.page.deliveryCheck = true
    await vi.advanceTimersByTimeAsync(0)
    return f
  }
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
    await vi.advanceTimersByTimeAsync(3200)
    expect(await result).toBe(false)
    expect(state().delivery).toBe('unknown')
    expect(clear).not.toHaveBeenCalled()
    page.entries = [user]
    page.after = 'after'
    await vi.advanceTimersByTimeAsync(2500)
    expect(clear).toHaveBeenCalledOnce()
    expect(state()).toMatchObject({ delivery: 'verified', error: null })
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    await vi.advanceTimersByTimeAsync(4100)
    expect(state().delivery).toBeUndefined()
    chat.dispose()
  })
  it('发送中在记录末尾显示占位，会话记录写入本条消息后改由记录显示', async () => {
    const { chat, page, state } = await setup()
    const result = chat.send('继续')
    await vi.advanceTimersByTimeAsync(0)
    expect(state().items.at(-1)).toMatchObject({ kind: 'user', text: '继续', pending: true })
    await vi.advanceTimersByTimeAsync(200)
    page.entries = [user]
    page.after = 'new'
    await vi.advanceTimersByTimeAsync(300)
    expect(await result).toBe(true)
    expect(state().items).toEqual([expect.objectContaining({ kind: 'user', id: 'new', text: '继续' })])
    chat.dispose()
  })
  it('未能写入终端时撤下发送占位，由调用方保留草稿', async () => {
    const { chat, input, state } = await setup()
    input.mockRejectedValueOnce(new Error('offline'))
    const result = chat.send('继续')
    expect(state().items.at(-1)).toMatchObject({ pending: true })
    await vi.advanceTimersByTimeAsync(500)
    expect(await result).toBe(false)
    expect(state().items).toEqual([])
    chat.dispose()
  })
  it('回执晚于转录时保留首条核对结果，不把增量本身当成发送成功', async () => {
    const { chat, page, state } = await setup()
    const result = chat.send('继续')
    await vi.advanceTimersByTimeAsync(200)
    const submitted = page.submitted
    page.submitted = undefined
    page.entries = [user]
    page.after = 'new'
    await vi.advanceTimersByTimeAsync(250)
    expect(state().delivery).toBe('sending')
    page.entries = []
    page.submitted = submitted
    await vi.advanceTimersByTimeAsync(300)
    expect(await result).toBe(true)
    expect(state().delivery).toBe('verified')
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
  it.each(['正文', '图片', '多条', '重置', '旧记录'])('%s 不匹配或无法归属，保留草稿且不补发', async (reason) => {
    const { chat, page, state, input } = await setup()
    if (reason === '旧记录') page.entries = [user]
    const clear = vi.fn()
    const result = chat.send(user.text, reason === '图片' ? ['/tmp/one.png'] : [], clear)
    await vi.advanceTimersByTimeAsync(300)
    page.entries = reason === '正文' ? [{ ...user, text: '继' }]
      : reason === '多条' ? [user, { ...user, id: 'duplicate' }] : [user]
    page.after = 'next'
    if (reason === '重置') page.reset = true
    await vi.advanceTimersByTimeAsync(3600)
    expect(await result).toBe(false)
    expect(state().delivery).toBe(['正文', '图片'].includes(reason) ? 'mismatch' : 'unknown')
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
    expect(read.mock.calls).toHaveLength(before)
    await vi.advanceTimersByTimeAsync(300)
    expect(await result).toBe(true)
    expect(state().delivery).toBe('verified')
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['image', 'paste', 'submit'])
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

it('命令提示区分直接选模型和原生菜单，不展示压缩指令的正文', () => {
  expect(terminalCommandNotice(' /model opus ')).toContain('/model opus')
  expect(terminalCommandNotice('/model')).toContain('切换到「终端」')
  const notice = terminalCommandNotice('/compact 保留最近三轮')
  expect(notice).toContain('/compact')
  expect(notice).not.toContain('保留最近三轮')
})

describe('Claude 终端权限模式', () => {
  const auto = '⏵⏵ auto mode on (shift+tab to cycle) · ← for agents'
  const manual = '⏸ manual mode on · ← for agents'
  const edits = '⏵⏵ accept edits on (shift+tab to cycle)'
  const plan = '⏸ plan mode on (shift+tab to cycle)'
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
    expect(terminalPermissionMode([...lines(), '⏵⏵ bypass permissions on'])).toBeUndefined()
    expect(terminalPermissionMode([...lines(), manual])).toBe('default')
    expect(terminalPermissionMode([...lines(), '⏸️ plan mode on'])).toBe('plan')
    expect(terminalPermissionMode([...lines(), auto + ' · esc to interrupt'])).toBeUndefined()
    expect(terminalPermissionFooter([...lines(), plan + ' · esc to interrupt'])).toEqual({ mode: 'plan', busy: true })
    expect(terminalPermissionFooter([...lines(), plan])).toEqual({ mode: 'plan', busy: false })
  })
  it('运行中打开聊天时按底栏展示当前档位，但不允许切换', async () => {
    vi.useFakeTimers()
    const f = fixture()
    f.page.permissionCycle = true
    f.page.status = { state: 'working', source: 'hook' }
    f.show([...lines(), edits + ' · esc to interrupt'])
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().permissionMode).toBe('acceptEdits')
    expect(f.state().canCyclePermission).toBe(false)
    f.chat.dispose()
  })
  it('底栏暂时读不到标记时沿用上次档位，但不允许切换', async () => {
    const { chat, show, state } = await setup()
    expect(state().canCyclePermission).toBe(true)
    show([...lines(), auto + ' · esc to interrupt'])
    await vi.advanceTimersByTimeAsync(1200)
    expect(state().permissionMode).toBe('auto')
    expect(state().canCyclePermission).toBe(false)
    show([...lines(), plan])
    await vi.advanceTimersByTimeAsync(1200)
    expect(state().permissionMode).toBe('plan')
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
    await vi.advanceTimersByTimeAsync(3500)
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
    expect(state().error).toContain('当前会话未提供「替我批准」')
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
    await vi.advanceTimersByTimeAsync(200)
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
    ['a\n\nb', 'a\n  \n  b'],
    ['a\n\n\n  b', 'a\n\n\n    b'],
    ['  a \n  b\n  c', '  a\n    b\n    c'],
    ['hello   world   '.repeat(6), 'hello   world   hello   world   hello   world   hello\n  world   hello   world   hello   world'],
    ['  a  b  ', '  a  b   '],
    ['a\r\n    b', 'a\n      b '],
    ['abc\tdef\tghi', 'abc    def    ghi '],
    ['a\n\tb', 'a\n      b '],
    ['中文测试'.repeat(9), '中文测试'.repeat(7) + '\n  中文测试中文测试 '],
    ['中英文 soft wrap with spaces 中英文 soft wrap with spaces', '中英文 soft wrap with spaces 中英文 soft wrap with\n  spaces '],
    ['/model ' + 'a'.repeat(60), '/model\n  ' + 'a'.repeat(56) + '\n  aaaa'],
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
    const { chat, page, state, read } = fixture()
    page.entries = [{ id: 'new', kind: 'user', text: 'new' }]
    await vi.advanceTimersByTimeAsync(1200)
    page.entries = [{ id: 'old', kind: 'user', text: 'old' }]
    await chat.earlier()
    expect(state().items.map((item) => item.id)).toEqual(['old', 'new'])
    page.reset = true
    page.entries = []
    page.before = undefined
    await vi.advanceTimersByTimeAsync(1300)
    expect(read).toHaveBeenLastCalledWith({ termId: 't', sessionId: 's', after: 'end', includeImages: true })
    expect(state().items).toEqual([])
    chat.dispose()
  })
})

it('首页轮数太少时自动补读更早几页，够数或到顶即停', async () => {
  vi.useFakeTimers()
  const { chat, page, state, read } = fixture()
  let older = 0
  read.mockImplementation(async (params: { before?: string }) => params.before
    ? { ...page, entries: [{ id: 'old' + ++older, kind: 'user', text: 'old' }], before: older < 5 ? 'b' + older : undefined }
    : { ...page })
  await vi.advanceTimersByTimeAsync(0)
  // 首页为空：补读到三轮即停，不会一路读到顶。
  const earlier = () => read.mock.calls.filter(([p]) => (p as { before?: string }).before).length
  expect(earlier()).toBe(3)
  expect(state().items.map((item) => item.id)).toEqual(['old3', 'old2', 'old1'])
  expect(state().hasEarlier).toBe(true)
  // 之后的增量读取不再补读。
  await vi.advanceTimersByTimeAsync(3000)
  expect(earlier()).toBe(3)
  chat.dispose()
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

  it('排队消息逐条发送，取回的消息不发，原轮结束后只提交第一条', async () => {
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
    expect(input.mock.calls[0]?.[0].text).toBe('第一句')
    expect(state().queued).toEqual(['第二句'])
    chat.dispose()
  })

  it.each(['断线', '切视图'])('%s只暂时挂起，回到同一轮后照常发送一次', async (reason) => {
    const { chat, page, state, read, input } = await working()
    expect(chat.enqueue?.('待发送')).toBe(true)
    if (reason === '断线') read.mockRejectedValueOnce(new Error('offline'))
    if (reason === '切视图') { chat.setVisible?.(false); chat.setVisible?.(true) }
    await vi.advanceTimersByTimeAsync(800)
    expect(state().queuePaused).toBeFalsy()
    page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(3000)
    expect(input.mock.calls.map(([p]) => p.action)).toEqual(['paste', 'submit'])
    expect(state().queued).toEqual([])
    chat.dispose()
  })

  it('挂起期间换轮则转为暂停，不补发', async () => {
    const { chat, page, state, input } = await working()
    expect(chat.enqueue?.('待发送')).toBe(true)
    chat.setVisible?.(false)
    page.queueTurn = 'other'
    chat.setVisible?.(true)
    await vi.advanceTimersByTimeAsync(800)
    page.status = { state: 'done', source: 'hook' }
    page.queueTurn = 'current'
    await vi.advanceTimersByTimeAsync(2400)
    expect(state()).toMatchObject({ queued: ['待发送'], queuePaused: true })
    expect(input).not.toHaveBeenCalled()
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

  it.each(['换轮', '推断完成', '提示符非空'])('%s后暂停，恢复正常也不补发', async (reason) => {
    const { chat, page, state, input, show } = await working()
    expect(chat.enqueue?.('待发送')).toBe(true)
    if (reason === '换轮') page.queueTurn = 'other'
    if (reason === '推断完成') page.status = { state: 'done', source: 'output' }
    if (reason === '提示符非空') {
      page.status = { state: 'done', source: 'hook' }
      show(lines('draft'))
    }
    await vi.advanceTimersByTimeAsync(800)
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

it('会话未回报强度时按所选模型的默认档显示，不支持强度的模型不显示', () => {
  const option = (model: string, efforts: string[]): ModelOption => ({
    model, displayName: model, efforts: efforts.map((value) => ({ value })), defaultEffort: efforts.length ? 'medium' : null,
  }) as unknown as ModelOption
  const models = [option('claude-sonnet-5-5', ['low', 'medium', 'high']), option('claude-haiku-5-5', [])]
  const caps = { commandPicker: true, effortPicker: true }
  expect(terminalModelChoices(models, 'claude-sonnet-5-5', true, undefined, caps).effort).toBe('medium')
  expect(terminalModelChoices(models, 'claude-sonnet-5-5', true, undefined, { ...caps, effort: 'high' }).effort).toBe('high')
  expect(terminalModelChoices(models, 'claude-haiku-5-5', true, undefined, { ...caps, effort: 'high' }).effort).toBeUndefined()
})
