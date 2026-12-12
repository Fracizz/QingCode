import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TerminalChatReadResult, TerminalChatInputParams } from '../../protocol/src/terminalChat'
import { claudePrompt, createTerminalChat, type TerminalChatState } from './terminalChat'

const rule = '─'.repeat(50)
const lines = (value = '') => ['❯ old', rule, '❯\u00a0' + value, rule, ' ? for shortcuts']

function fixture() {
  const page: TerminalChatReadResult = { entries: [], after: 'end', before: 'first', writable: true, revision: '0' }
  let screen = lines()
  let state!: TerminalChatState
  const input = vi.fn(async (params: TerminalChatInputParams) => {
    expect(params.revision).toBe(page.revision)
    if (params.action === 'command') screen = lines(params.text)
    if (params.action === 'image') screen = lines('[Image #1]')
    if (params.action === 'paste') screen = lines((claudePrompt(screen) ?? '') + (params.text!.length > 100 ? '[Pasted text #2 +3 lines]' : params.text!))
    if (params.action === 'submit') {
      page.submitted = params.sendId
      screen = lines()
    }
    page.revision += '1'
    return { revision: page.revision }
  })
  const read = vi.fn(async () => ({ ...page }))
  const chat = createTerminalChat({ input, read }, () => screen, (s) => { state = s }, { termId: 't', sessionId: 's' })
  chat.start()
  return { chat, page, read, input, state: () => state, show: (next: string[]) => { screen = next } }
}

afterEach(() => vi.useRealTimers())

describe('终端聊天', () => {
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
    await vi.advanceTimersByTimeAsync(1300)
    expect(read).toHaveBeenLastCalledWith({ termId: 't', sessionId: 's', after: 'end' })
    expect(state().items).toEqual([])
    chat.dispose()
  })
})
