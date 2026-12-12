import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TerminalChatInputParams, TerminalChatReadResult } from '../../protocol/src/terminalChat'
import { createTerminalChat, type TerminalChatState } from './terminalChat'
import { terminalCommandPicker, terminalCommandResult } from './terminalCommandPicker'

const border = '▔'.repeat(46)
const rule = '─'.repeat(46)
const levels = ['low', 'medium', 'high', 'xhigh', 'max']
const keys = '←/→ to adjust · s to use this session only · enter to save · esc to cancel'
const maxKeys = '←/→ to adjust · enter to use this session only · esc to cancel'
const prompt = (text = '') => [rule, '❯ ' + text, rule, '⏸ manual mode on']
const slider = (at = 2) => {
  const column = [1, 10, 20, 30, 40][at]!
  return [
    border, '  Effort', '  Faster                             Smarter',
    '  ' + '─'.repeat(column) + '▲' + '─'.repeat(41 - column),
    '  low     medium     high     xhigh      max',
    '                Ultracode  off', '                tab to toggle',
    at === 4 ? maxKeys : keys,
  ]
}
const confirmation = (model: boolean, name: string) => [
  border, model ? '  Switch model?' : '  Change effort level?',
  '  Your next response will be slower and use', '  more tokens',
  '  This conversation is cached for the',
  '  current ' + (model ? 'model' : 'effort level') + '. Switching to',
  '  ' + name + ' means the full history', '  gets re-read.',
  '  ❯ 1. Yes, switch to ' + name, '    2. No, go back',
  '  enter to confirm · esc to cancel',
]
const effortPrompt = (level: string) => [
  '❯ /effort', '  ⎿  Set effort level to ' + level + ' (this session',
  '     only): Balanced approach', ...prompt(),
]
const model = 'deepseek-v4-flash[1m]'
const modelPrompt = ['❯ /model opus', '  ⎿  Set model to ' + model + ' and saved as your default for new sessions', ...prompt()]

describe('Claude CLI 2.1.341 原生选择区', () => {
  it.each(levels)('按光标实际位置读取 %s，兼容宽屏与手机窄屏', (level) => {
    const at = levels.indexOf(level)
    const expected = { kind: 'effort', selected: level, levels }
    const rows = slider(at)
    expect(terminalCommandPicker(rows, '/effort')).toEqual(expected)
    const wide = [rule, rows[1]!, rows[2]!, rows[3] + '      Ultracode  off', rows[4] + '      tab to toggle', rows.at(-1)!]
    expect(terminalCommandPicker(wide, '/effort')).toEqual(expected)
    const narrow = [border, '  Effort', (at ? '‹ ' : '') + level + (at === 4 ? '' : ' ›'),
      '  Ultracode  off', '  tab to toggle', ...(at === 4 ? [maxKeys] : ['←/→ to adjust · s to use this', 'session only · enter to save · esc', 'to cancel'])]
    expect(terminalCommandPicker(narrow, '/effort')).toEqual(expected)
  })

  it('只读输入区尾部，不接受历史回显、工具审批、目标不一致或持久化菜单', () => {
    expect(terminalCommandPicker([...slider(), ...prompt()], '/effort')).toBeUndefined()
    expect(terminalCommandPicker([...slider().slice(0, -1), 'enter to save · esc to cancel'], '/effort')).toBeUndefined()
    expect(terminalCommandPicker(confirmation(true, model), '/model')).toBeUndefined()
    expect(terminalCommandPicker(confirmation(false, 'low'), '/effort', 'medium')).toBeUndefined()
    expect(terminalCommandPicker(confirmation(false, 'low'), '/effort')).toBeUndefined()
    expect(terminalCommandPicker(confirmation(false, 'low'), '/model low')).toBeUndefined()
    const invalid = confirmation(true, model)
    invalid[8] = '❯ 1. Yes, switch to opus'
    expect(terminalCommandPicker(invalid, '/model opus')).toBeUndefined()
    expect(terminalCommandPicker([...confirmation(true, model), '❯ 1. Yes'], '/model opus')).toBeUndefined()
    expect(terminalCommandPicker([...prompt(), 'Allow Bash?', '❯ 1. Yes', 'enter to confirm · esc to cancel'], '/model opus')).toBeUndefined()
  })

  it('按最近命令的实际回显读取结果', () => {
    expect(terminalCommandPicker(confirmation(true, 'Opus 5.5'), '/model opus')?.kind).toBe('confirm')
    expect(terminalCommandPicker(confirmation(true, 'unknown name'), '/model opus')).toBeUndefined()
    expect(terminalCommandResult(modelPrompt, '/model opus')).toBe(model)
    expect(terminalCommandResult(['❯ /model opus', ' ⎿  Kept model as ' + model, ...prompt()], '/model opus')).toBe(model)
    expect(terminalCommandResult(['❯ /model opus', ' ⎿  Set model to Opus 5.5 and saved as', '  your default for new sessions', ...prompt()], '/model opus')).toBe('Opus 5.5')
    expect(terminalCommandResult(['❯ /model opus', ' ⎿  Set model to deepseek-v4-', '  flash[1m]', ...prompt()], '/model opus')).toBeUndefined()
    expect(terminalCommandResult([...modelPrompt, ...effortPrompt('high')], '/model opus')).toBeUndefined()
    expect(terminalCommandResult(effortPrompt('medium'), '/effort')).toBe('medium')
  })

  it('46 列手机上尾注和警告分别折行', () => {
    const medium = [...slider(1).slice(0, -1), '  ←/→ to adjust · s to use this session only', '  · enter to save · esc to cancel']
    expect(terminalCommandPicker(medium, '/effort')?.kind).toBe('effort')
    const max = [...slider(4).slice(0, 5), '  May use excessive tokens resulting in long',
      '  response times or overthinking. Use', '  sparingly for the hardest tasks.', ...slider(4).slice(5, -1),
      '  ←/→ to adjust · enter to use this session', '  only · esc to cancel']
    expect(terminalCommandPicker(max, '/effort')).toMatchObject({ kind: 'effort', selected: 'max' })
  })
})

function fixture(command = '/effort', supported = true) {
  vi.useFakeTimers()
  const page: TerminalChatReadResult = { revision: '0', writable: true, entries: [], effortPicker: true, modelIds: true,
    commandPicker: supported, status: { state: 'done', source: 'hook' }, model: 'reported' }
  let rows: string[] | null = prompt()
  let state!: TerminalChatState
  let index = 2
  const input = vi.fn(async (params: TerminalChatInputParams) => {
    expect(page.revision).toBe(params.revision)
    if (params.action === 'command') rows = prompt(params.text)
    if (params.action === 'submit') rows = command === '/effort' ? slider(index) : confirmation(true, model)
    if (params.action === 'effortLeft') rows = slider(--index)
    if (params.action === 'effortRight') rows = slider(++index)
    if (params.action === 'effortSession') rows = confirmation(false, levels[index]!)
    if (params.action === 'confirmSwitch') rows = command === '/effort' ? effortPrompt(levels[index]!) : modelPrompt
    if (params.action === 'cancelPicker') rows = rows?.some((line) => line.includes('Change effort')) ? slider(index) : prompt()
    return { revision: page.revision += '1' }
  })
  const read = vi.fn(async () => ({ ...page }))
  const chat = createTerminalChat({ input, read }, () => rows, (value) => { state = value }, { termId: 't', sessionId: 's' })
  chat.start()
  async function run(promise: Promise<boolean>) {
    await vi.advanceTimersByTimeAsync(1100)
    return promise
  }
  async function open() {
    await vi.advanceTimersByTimeAsync(0)
    expect(await run(chat.send(command))).toBe(true)
  }
  const actions = () => input.mock.calls.map(([params]) => params.action)
  return { chat, open, run, page, read, input, actions, state: () => state, show: (value: string[] | null) => { rows = value } }
}

afterEach(() => vi.useRealTimers())

describe('本次聊天命令的交互归属', () => {
  it('逐步观察档位，仅保存当前会话，二次确认必须再点一次', async () => {
    const f = fixture()
    await f.open()
    expect(f.state()).toMatchObject({ picker: { kind: 'effort', selected: 'high' }, writable: false, notice: null })
    expect(await f.chat.pickCommand('confirm')).toBe(false)
    const selected = f.chat.pickCommand('low')
    expect(await f.chat.pickCommand('max')).toBe(false)
    expect(await f.run(selected)).toBe(true)
    expect(f.actions()).toEqual(['command', 'submit', 'effortLeft', 'effortLeft', 'effortSession'])
    expect(f.state().picker).toEqual({ kind: 'confirm', setting: 'effort', target: 'low' })
    expect(await f.run(f.chat.pickCommand('confirm'))).toBe(true)
    expect(f.state()).toMatchObject({ effort: 'low', writable: true, picker: undefined })
    expect(new Set(f.input.mock.calls.map(([p]) => p.sendId)).size).toBe(1)
    f.page.revision = 'manual'
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().effort).toBeUndefined()
    f.chat.dispose()
  })

  it('只有本次提交的模型命令可确认，展示 CLI 解析结果，不覆盖主会话报告', async () => {
    const f = fixture('/model opus')
    await f.open()
    expect(f.state().picker).toEqual({ kind: 'confirm', setting: 'model', target: model })
    expect(await f.run(f.chat.pickCommand('confirm'))).toBe(true)
    expect(f.actions()).toEqual(['command', 'submit', 'confirmSwitch'])
    expect(f.state().model).toBe('reported')
    expect(f.state().commandNotice).toContain(model)
    f.page.model = 'actual'
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().commandNotice).toBeUndefined()
    expect(await f.chat.pickCommand('confirm')).toBe(false)
    f.chat.dispose()
  })

  it('跨轮只使用主会话报告的档位，失效后清空标签', async () => {
    const f = fixture()
    await f.open()
    expect(await f.run(f.chat.pickCommand('medium'))).toBe(true)
    expect(await f.run(f.chat.pickCommand('confirm'))).toBe(true)
    expect(f.state().effort).toBe('medium')
    f.page.effort = 'high'
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().effort).toBe('high')
    for (const state of ['working', 'done'] as const) {
      f.page.status = { state, source: 'hook' }
      f.page.revision = state
      await vi.advanceTimersByTimeAsync(1200)
      expect(f.state().effort).toBe('high')
    }
    f.page.effort = undefined
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().effort).toBeUndefined()
    f.chat.dispose()
  })

  it('取消强度确认，识别退回的选择器再退出，不替用户选择', async () => {
    const f = fixture()
    await f.open()
    expect(await f.run(f.chat.pickCommand('max'))).toBe(true)
    expect(f.state().picker).toEqual({ kind: 'confirm', setting: 'effort', target: 'max' })
    expect(await f.run(f.chat.pickCommand('cancel'))).toBe(true)
    expect(f.actions()).toEqual(['command', 'submit', 'effortRight', 'effortRight', 'effortSession', 'cancelPicker', 'cancelPicker'])
    expect(f.state()).toMatchObject({ picker: undefined, writable: true, effort: undefined })
    f.chat.dispose()
  })

  it.each(['旧目标', '超时', '切换视图', '接管', '审批', '断线', '屏幕改变'])('%s 后不允许接续操作', async (reason) => {
    const f = fixture('/model opus', reason !== '旧目标')
    await f.open()
    if (reason === '超时') await vi.advanceTimersByTimeAsync(121000)
    if (reason === '切换视图') { f.chat.setVisible?.(false); f.chat.setVisible?.(true) }
    if (reason === '接管') f.page.revision = 'other'
    if (reason === '审批') f.page.status = { state: 'blocked', source: 'hook' }
    if (reason === '断线') f.read.mockRejectedValueOnce(new Error('offline'))
    if (reason === '屏幕改变') f.show(confirmation(true, 'other-model'))
    expect(await f.chat.pickCommand('confirm')).toBe(false)
    expect(f.actions()).toEqual(['command', 'submit'])
    f.chat.dispose()
  })

  it('切换过程中光标不符合预期即停，不补发按键', async () => {
    const f = fixture()
    await f.open()
    const selected = f.chat.pickCommand('max')
    await vi.advanceTimersByTimeAsync(20)
    f.show(slider(1))
    expect(await f.run(selected)).toBe(false)
    expect(f.actions()).toEqual(['command', 'submit', 'effortRight'])
    f.chat.dispose()
  })
})
