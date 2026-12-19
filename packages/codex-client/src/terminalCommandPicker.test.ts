import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TerminalChatInputParams, TerminalChatReadResult } from '../../protocol/src/terminalChat'
import { toModelOptions } from './modelSelection'
import { createTerminalChat, terminalModelChoices, type TerminalChatState } from './terminalChat'
import { terminalCommandPicker, terminalEffortResult, terminalEffortStatus, terminalModelResult, terminalScreenEffort } from './terminalCommandPicker'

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
// 2.1.345 的宽屏面板把费用说明画在滑块与按键提示之间。
const estimatedSlider = (at = 2) => {
  const rows = slider(at)
  const hint = at === 1 ? 'The default effort for this model'
    : at === 4 ? 'May use excessive tokens resulting in long response times or overthinking. Use sparingly for the hardest tasks. (~10.2x)'
    : '~' + [0.9, 1, 1.9, 3.5][at] + 'x the estimated cost of medium (the default)'
  return [rule, rows[1]!, rows[2]!, rows[3] + '      Ultracode  off', rows[4] + '      tab to toggle',
    '', hint, '', rows.at(-1)!]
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
const effortStatusPrompt = ['❯ /effort status', '  ⎿  Current effort level: low (Quick,',
  '     straightforward implementation with minimal overhead)', ...prompt()]

describe('Claude CLI 原生选择区', () => {
  it.each(levels)('按光标实际位置读取 %s，兼容宽屏与手机窄屏', (level) => {
    const at = levels.indexOf(level)
    const expected = { kind: 'effort', selected: level, levels }
    const rows = slider(at)
    expect(terminalCommandPicker(rows, '/effort')).toEqual(expected)
    expect(terminalCommandPicker(estimatedSlider(at), '/effort')).toEqual(expected)
    const wide = [rule, rows[1]!, rows[2]!, rows[3] + '      Ultracode  off', rows[4] + '      tab to toggle', rows.at(-1)!]
    expect(terminalCommandPicker(wide, '/effort')).toEqual(expected)
    const narrow = [border, '  Effort', (at ? '‹ ' : '') + level + (at === 4 ? '' : ' ›'),
      '  Ultracode  off', '  tab to toggle', ...(at === 4 ? [maxKeys] : ['←/→ to adjust · s to use this', 'session only · enter to save · esc', 'to cancel'])]
    expect(terminalCommandPicker(narrow, '/effort')).toEqual(expected)
  })

  it('Windows 2.1.340 保留滑块缩进，接受行尾擦除空格和首字母大写的按键名', () => {
    const rows = slider()
    const wide = [border, rows[1]!, rows[2]!, rows[3] + '      Ultracode  off              ',
      rows[4] + '      Tab to toggle', keys.replace('enter', 'Enter').replace('esc', 'Esc')]
    expect(terminalCommandPicker(wide, '/effort')?.kind).toBe('effort')
    const confirm = confirmation(false, 'medium')
    confirm[confirm.length - 1] = 'Enter to confirm · Esc to cancel'
    expect(terminalCommandPicker(confirm, '/effort', 'medium')).toMatchObject({ kind: 'confirm', target: 'medium' })
  })

  it('识别含费用说明的滑块和换行的窄屏面板，仍需完整的本次会话操作提示', () => {
    const wide = estimatedSlider()
    expect(terminalCommandPicker(wide, '/effort')).toMatchObject({ kind: 'effort', selected: 'high' })
    const narrow = [border, 'Effort', '‹ high ›', '~1.9x the estimated cost of', 'medium (the default)', keys]
    expect(terminalCommandPicker(narrow, '/effort')?.kind).toBe('effort')
    expect(terminalCommandPicker([...wide.slice(0, -1), 'enter to save · esc to cancel'], '/effort')).toBeUndefined()
    expect(terminalCommandPicker([...wide.slice(0, -1), 'Allow access?', keys], '/effort')).toBeUndefined()
    expect(terminalCommandPicker([...wide, '❯ 1. Yes'], '/effort')).toBeUndefined()
  })

  it('从启动横幅或输入区档位标记读取强度，不使用历史、未确认的光标或自定义状态行', () => {
    const banner = [' ▐▛███▛█   Claude Code v2.1.345', '▝▜██████▀  Sonnet 5.5 with high effort · Claude Max']
    expect(terminalScreenEffort([...banner, ...prompt()])).toBe('high')
    expect(terminalScreenEffort([...banner, ...prompt()], 'confirmation')).toBeUndefined()
    expect(terminalScreenEffort([...banner, ...effortPrompt('low')])).toBeUndefined()
    for (const [i, symbol] of ['○', '◐', '●', '◉', '◈'].entries()) {
      expect(terminalScreenEffort([...banner, '  ' + symbol + ' ' + levels[i] + ' · /effort  ', ...prompt()])).toBe(levels[i])
    }
    expect(terminalScreenEffort(['● high · /effort', '历史正文', ...prompt(), 'Sonnet 5.5 high'])).toBeUndefined()
    expect(terminalScreenEffort([...banner, ...estimatedSlider(1)])).toBeUndefined()
  })

  it('读取手机窄屏中折行的启动横幅和档位提示', () => {
    const banner = ['▐▛██▛█ Claude Code v2.1.345', '▝▜███▀ Opus 5.5 with',
      '      xhigh effort ·', '      Claude Max']
    expect(terminalScreenEffort([...banner, ...prompt()])).toBe('xhigh')
    expect(terminalScreenEffort([...banner, ...prompt()], 'confirmation')).toBeUndefined()
    expect(terminalScreenEffort(['◐ medium ·', '  /effort', ...prompt()])).toBe('medium')
    expect(terminalScreenEffort(['◐ medium ·', '  /effort', '历史正文', ...prompt()])).toBeUndefined()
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
    expect(terminalModelResult(modelPrompt, '/model opus')).toEqual({ model, changed: true })
    expect(terminalModelResult(['❯ /model opus', ' ⎿  Kept model as ' + model, ...prompt()], '/model opus')).toEqual({ model, changed: false })
    expect(terminalModelResult(['❯ /model opus', ' ⎿  Set model to Opus 5.5 and saved as', '  your default for new sessions', ...prompt()], '/model opus')?.model).toBe('Opus 5.5')
    expect(terminalModelResult(['❯ /model opus', ' ⎿  Set model to deepseek-v4-', '  flash[1m]', ...prompt()], '/model opus')).toBeUndefined()
    expect(terminalModelResult([...modelPrompt, ...effortPrompt('high')], '/model opus')).toBeUndefined()
    expect(terminalEffortResult(effortPrompt('medium'))).toBe('medium')
    expect(terminalEffortStatus(effortStatusPrompt)).toBe('low')
    expect(terminalEffortStatus(['❯ /effort status', ' ⎿ Effort level: auto (currently medium)', ...prompt()])).toBe('medium')
    expect(terminalEffortStatus(['❯ /effort status', ' ⎿ Effort level: auto', ...prompt()])).toBe('auto')
    expect(terminalEffortStatus([...effortStatusPrompt, ...modelPrompt])).toBeUndefined()
    expect(terminalEffortStatus(['❯ /effort status', ' ⎿ Current effort level: low (Quick,', ...prompt()])).toBeUndefined()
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

function fixture(command = '/effort', supported = true, renderSlider = slider, modelConfirm = true) {
  vi.useFakeTimers()
  const page: TerminalChatReadResult = { revision: '0', writable: true, entries: [], effortPicker: true, modelIds: true,
    commandPicker: supported, status: { state: 'done', source: 'hook' }, model: 'reported' }
  let rows: string[] | null = prompt()
  let state!: TerminalChatState
  let index = 2
  let pasted: string | undefined
  const input = vi.fn(async (params: TerminalChatInputParams) => {
    expect(page.revision).toBe(params.revision)
    if (params.action === 'command') {
      pasted = params.text
      rows = prompt(pasted)
    }
    if (params.action === 'submit') {
      rows = pasted === '/effort status' ? effortStatusPrompt : command === '/effort' ? renderSlider(index)
        : modelConfirm ? confirmation(true, model) : modelPrompt
    }
    if (params.action === 'effortLeft') rows = renderSlider(--index)
    if (params.action === 'effortRight') rows = renderSlider(++index)
    if (params.action === 'effortSession') rows = confirmation(false, levels[index]!)
    if (params.action === 'confirmSwitch') rows = command === '/effort' ? effortPrompt(levels[index]!) : modelPrompt
    if (params.action === 'cancelPicker') rows = rows?.some((line) => line.includes('Change effort')) ? renderSlider(index) : prompt()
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

describe('终端模型菜单', () => {
  const capabilities = { commandPicker: true, effortPicker: true, fastModeCommand: true }
  const opus = { model: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', supportsFastMode: true,
    supportedReasoningEfforts: ['low', 'high', 'persistent'].map((reasoningEffort) => ({ reasoningEffort })) }
  const models = toModelOptions([{ model: 'default', resolvedModel: opus.resolvedModel }, opus], 'claude')
  it.each(['opus', 'Opus 5.5', 'Claude Opus 5.5', opus.resolvedModel])('会话回报 %s 时匹配同一项，按目标能力展示分段', (model) => {
    const choices = terminalModelChoices(models, model, true, capabilities)
    expect(choices.selected).toBe('opus')
    expect(choices.efforts.map((item) => item.value)).toEqual(['low', 'high'])
    expect(choices.speeds.map((item) => item.label)).toEqual(['标准', '快速'])
    expect(choices.speedId).toBeNull()
    expect(terminalModelChoices(models, model, true, { ...capabilities, fastMode: true }).speedId).toBe('fast')
  })
  it('旧缓存没有快速模式字段时仍提供速度，目录明确不支持时隐藏', () => {
    const speeds = (entries: object[], model: string) =>
      terminalModelChoices(toModelOptions(entries, 'claude'), model, true, capabilities).speeds.length
    const { supportsFastMode: _, ...old } = opus
    expect(speeds([old, { model: 'haiku' }], 'opus')).toBe(2)
    expect(speeds([opus, { model: 'haiku' }], 'haiku')).toBe(0)
    expect(speeds([{ ...opus, supportsFastMode: false }], 'opus')).toBe(0)
  })
  it('不猜测默认值、重名、旧版或不支持的模型', () => {
    const duplicate = toModelOptions([opus, { ...opus, model: 'another' }], 'claude')
    for (const choice of [
      terminalModelChoices(duplicate, 'Opus 5.5', true, capabilities),
      terminalModelChoices(models, 'Opus 5', true, capabilities),
      terminalModelChoices(models, undefined, true, capabilities),
    ]) expect(choice).toMatchObject({ selected: undefined, efforts: [], speeds: [] })
    expect(terminalModelChoices(models, 'opus', true)).toMatchObject({ efforts: [], speeds: [] })
    expect(terminalModelChoices(models, 'default', true, capabilities)).toMatchObject({ efforts: [], speeds: [] })
  })
  it('会话还没上报模型时按启动参数显示，但不提供档位与速度', () => {
    // 新建会话显式传了 --model：直接显示该模型。
    expect(terminalModelChoices(models, undefined, true, { ...capabilities, launchModel: 'opus' }))
      .toMatchObject({ selected: 'opus', label: 'Opus 5.5', efforts: [], speeds: [] })
    // 没传 --model：等同列表里的默认项。
    expect(terminalModelChoices(models, undefined, true, { ...capabilities, launchModel: 'default' }))
      .toMatchObject({ selected: 'default', efforts: [], speeds: [] })
    // 上报到来后以上报为准。
    expect(terminalModelChoices(models, 'opus', true, { ...capabilities, launchModel: 'default' }))
      .toMatchObject({ selected: 'opus', efforts: [{ value: 'low' }, { value: 'high' }] })
    // 列表还没加载时无法解析默认项，保持占位。
    expect(terminalModelChoices([], undefined, true, { ...capabilities, launchModel: 'default' }))
      .toMatchObject({ selected: undefined, label: '模型' })
  })
  it('模型列表未加载时按钮显示简短名称，提示保留完整 ID', () => {
    expect(terminalModelChoices([], 'claude-opus-5-5', true, capabilities))
      .toMatchObject({ label: 'Opus 5.5', tooltip: 'claude-opus-5-5' })
  })

  it('从手机窄屏的档位提示读取当前强度，即使终端里有未发送的输入', async () => {
    const f = fixture()
    f.show(['● high ·', '  /effort', ...prompt('已有草稿')])
    await vi.advanceTimersByTimeAsync(0)
    expect(f.state()).toMatchObject({ effort: 'high', writable: false })
    expect(f.input).not.toHaveBeenCalled()
    f.chat.dispose()
  })

  it('强度随主会话更新，普通输入和工具调用不清空屏幕识别结果，接管后失效', async () => {
    const f = fixture()
    f.page.effortRevision = 1
    f.show(['● high · /effort', ...prompt()])
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().effort).toBe('high')
    f.show(null)
    for (const state of ['working', 'done'] as const) {
      f.page.status = { state, source: 'hook' }
      f.page.revision = state
      await vi.advanceTimersByTimeAsync(1200)
      expect(f.state().effort).toBe('high')
    }
    f.page.effortRevision++
    f.page.effort = 'medium'
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().effort).toBe('medium')
    f.page.effort = undefined
    f.page.effortRevision++
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().effort).toBeUndefined()
    f.chat.dispose()
  })

  it.each([undefined, 1])('隐藏再显示时，有档位版本的目标沿用已识别的档位，版本变化才失效（档位版本 %s）', async (revision) => {
    const f = fixture()
    f.page.effortRevision = revision
    f.show(['● high · /effort', ...prompt()])
    // 首次回读在设置版本前已发出，等下一次回读带上档位版本。
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().effort).toBe('high')
    f.chat.setVisible?.(false)
    // 回来时 CLI 已不再画出档位。
    f.show(prompt())
    f.chat.setVisible?.(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.state().effort).toBe(revision === undefined ? undefined : 'high')
    if (revision !== undefined) {
      f.page.effortRevision = revision + 1
      await vi.advanceTimersByTimeAsync(1200)
      expect(f.state().effort).toBeUndefined()
    }
    f.chat.dispose()
  })

  it('运行中接入只能从实时档位提示补读，忽略旧横幅', async () => {
    const f = fixture()
    f.page.status = { state: 'working', source: 'hook' }
    await vi.advanceTimersByTimeAsync(0)
    f.show(['Claude Code v2.1.345', 'Opus 5.5 with high effort', ...prompt()])
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().working).toBe(true)
    expect(f.state().effort).toBeUndefined()
    f.show(['◐ medium ·', '/effort', ...prompt()])
    await vi.advanceTimersByTimeAsync(600)
    expect(f.state().effort).toBe('medium')
    expect(f.input).not.toHaveBeenCalled()
    f.chat.dispose()
  })

  it('换模型后忽略旧启动横幅，并显示新模型随后画出的实时档位', async () => {
    const f = fixture()
    f.page.effortRevision = 1
    const banner = ['Claude Code v2.1.345', 'Sonnet 5.5 with high effort']
    f.show([...banner, ...prompt()])
    await vi.advanceTimersByTimeAsync(0)
    expect(f.state().effort).toBe('high')
    f.page.model = 'Opus 5.5'
    f.page.effortRevision++
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().effort).toBeUndefined()
    f.show([...banner, '◐ medium ·', '/effort', ...prompt()])
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state()).toMatchObject({ model: 'Opus 5.5', effort: 'medium' })
    expect(f.input).not.toHaveBeenCalled()
    f.chat.dispose()
  })

  it.each([undefined, 1])('换模型且缺少档位回报时，主动打开原生面板可读档位，取消后继续显示（档位版本 %s）', async (revision) => {
    const f = fixture('/effort', true, estimatedSlider)
    f.page.effortRevision = revision
    await vi.advanceTimersByTimeAsync(0)
    f.page.model = 'Opus 5.5'
    f.page.effortRevision = revision === undefined ? undefined : revision + 1
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().effort).toBeUndefined()
    await f.open()
    expect(f.state()).toMatchObject({ effort: 'high', picker: { kind: 'effort', selected: 'high' } })
    expect(await f.run(f.chat.pickCommand('cancel'))).toBe(true)
    expect(f.actions()).toEqual(['command', 'submit', 'cancelPicker'])
    expect(f.state()).toMatchObject({ model: 'Opus 5.5', effort: 'high', picker: undefined, writable: true })
    f.chat.dispose()
  })

  it('点选档位后仅发送 /effort 和本次会话按键，重读历史仍须手动确认', async () => {
    const f = fixture()
    await vi.advanceTimersByTimeAsync(0)
    expect(await f.chat.setModelOption('changed', { effort: 'low' })).toBe(false)
    expect(await f.chat.setModelOption('reported', { effort: 'persistent' })).toBe(false)
    const selected = f.chat.setModelOption('reported', { effort: 'low' })
    expect(await f.chat.setModelOption('reported', { effort: 'high' })).toBe(false)
    expect(await f.run(selected)).toBe(true)
    expect(f.input.mock.calls[0]?.[0].text).toBe('/effort')
    expect(f.actions()).toEqual(['command', 'submit', 'effortLeft', 'effortLeft', 'effortSession'])
    expect(f.state().picker).toEqual({ kind: 'confirm', setting: 'effort', target: 'low' })
    expect(await f.run(f.chat.pickCommand('confirm'))).toBe(true)
    expect(f.state().effort).toBe('low')
    f.page.entries = [{ id: 'level', kind: 'effortSwitch', effort: 'low' }]
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().items).toEqual([{ id: 'level', kind: 'notice', text: '思考强度已切换为低' }])
    f.chat.dispose()
  })

  it('2.1.345 费用估算随档位变化时从高切到中，等用户确认后才显示实际回执', async () => {
    const f = fixture('/effort', true, estimatedSlider)
    await vi.advanceTimersByTimeAsync(0)
    const selected = f.chat.setModelOption('reported', { effort: 'medium' })
    await vi.advanceTimersByTimeAsync(4000)
    expect(await selected).toBe(true)
    expect(f.actions()).toEqual(['command', 'submit', 'effortLeft', 'effortSession'])
    expect(f.state()).toMatchObject({ error: null, picker: { kind: 'confirm', target: 'medium' } })
    expect(f.state().effort).toBeUndefined()
    expect(await f.run(f.chat.pickCommand('confirm'))).toBe(true)
    expect(f.state().effort).toBe('medium')
    f.chat.dispose()
  })

  it('手机 45 列从高切到中，默认档说明分批重画时等完整面板再保存一次', async () => {
    const narrow = (level: string, ...hint: string[]) => [
      '▔'.repeat(45), '  Effort', '  ‹ ' + level + ' ›', ...hint, '  Ultracode  off', '  tab to toggle',
      '  ←/→ to adjust · s to use this session ', '  only · enter to save · esc to cancel',
    ]
    const f = fixture('/effort', true, (at) => {
      if (at === 2) return narrow('high', '~1.5x the estimated cost of medium (the', 'default)')
      setTimeout(() => f.show(narrow('medium', 'The default effort for this model')), 160)
      return narrow('medium', 'The default effort for this model', 'default)')
    })
    f.show(['● high · /effort', ...prompt()])
    await vi.advanceTimersByTimeAsync(0)
    expect(await f.run(f.chat.setModelOption('reported', { effort: 'medium' }))).toBe(true)
    expect(f.actions()).toEqual(['command', 'submit', 'effortLeft', 'effortSession'])
    expect(f.state()).toMatchObject({ effort: 'high', error: null, picker: { kind: 'confirm', target: 'medium' } })
    expect(await f.run(f.chat.pickCommand('confirm'))).toBe(true)
    expect(f.state().effort).toBe('medium')
    f.chat.dispose()
  })

  it('首次显示真实强度，切换后慢一拍的会话记录不覆盖本次回执', async () => {
    const f = fixture('/effort', true, estimatedSlider)
    f.show(['● high · /effort', ...prompt()])
    await vi.advanceTimersByTimeAsync(0)
    expect(f.state().effort).toBe('high')
    f.page.effort = 'high'
    await f.open()
    expect(await f.run(f.chat.pickCommand('medium'))).toBe(true)
    expect(f.state().effort).toBe('high')
    expect(await f.run(f.chat.pickCommand('confirm'))).toBe(true)
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().effort).toBe('medium')
    f.page.effort = 'medium'
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().effort).toBe('medium')
    f.chat.dispose()
  })

  it('动画暂时未画完时等待读屏，切换回执档位错误时不报成功也不重发', async () => {
    const f = fixture('/effort', true, estimatedSlider)
    await f.open()
    f.show(null)
    const choice = f.chat.pickCommand('max')
    await vi.advanceTimersByTimeAsync(60)
    expect(f.actions()).toEqual(['command', 'submit'])
    f.show(estimatedSlider())
    expect(await f.run(choice)).toBe(true)
    const confirm = f.chat.pickCommand('confirm')
    await vi.advanceTimersByTimeAsync(20)
    f.show(effortPrompt('high'))
    expect(await f.run(confirm)).toBe(false)
    expect(f.state().effort).not.toBe('max')
    expect(f.actions()).toEqual(['command', 'submit', 'effortRight', 'effortRight', 'effortSession', 'confirmSwitch'])
    f.chat.dispose()
  })

  it('等待强度面板时被接管不再发键', async () => {
    const f = fixture()
    await vi.advanceTimersByTimeAsync(0)
    const selected = f.chat.setModelOption('reported', { effort: 'max' })
    await vi.advanceTimersByTimeAsync(250)
    f.page.revision = 'manual'
    expect(await f.run(selected)).toBe(false)
    expect(f.actions()).toEqual(['command', 'submit'])
    f.chat.dispose()
  })

  it.each(['超时', '接管', '审批'])('移动后面板尚未重画完成，%s 时不再发键', async (reason) => {
    const f = fixture()
    await f.open()
    const selected = f.chat.pickCommand('medium')
    await vi.advanceTimersByTimeAsync(20)
    f.show([border, 'Effort', '‹ medium ›', 'The default effort'])
    await vi.advanceTimersByTimeAsync(150)
    if (reason === '接管') f.page.revision = 'manual'
    if (reason === '审批') f.page.status = { state: 'blocked', source: 'hook' }
    if (reason !== '超时') f.show(slider(1))
    await vi.advanceTimersByTimeAsync(3200)
    expect(await selected).toBe(false)
    expect(f.actions()).toEqual(['command', 'submit', 'effortLeft'])
    expect(f.state().effort).not.toBe('medium')
    f.chat.dispose()
  })

  it('仅支持速度命令的目标能切换，不以命令提交成功推断速度', async () => {
    const f = fixture('/fast on')
    await vi.advanceTimersByTimeAsync(0)
    expect(await f.chat.setModelOption('reported', { fastMode: true })).toBe(false)
    f.page.fastModeCommand = true
    await vi.advanceTimersByTimeAsync(1200)
    expect(await f.run(f.chat.setModelOption('reported', { fastMode: true }))).toBe(true)
    expect(f.input.mock.calls[0]?.[0].text).toBe('/fast on')
    expect(f.actions()).toEqual(['command', 'submit'])
    expect(f.state().fastMode).toBeUndefined()
    f.page.fastMode = true
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().fastMode).toBe(true)
    f.chat.dispose()
  })
})

describe('目标支持直接切换思考强度', () => {
  const receipt = (level: string, note = 'saved as your default for new sessions') => [
    '❯ /effort ' + level, '  ⎿  Set effort level to ' + level + ' (' + note + '): Comprehensive', '     implementation', ...prompt(),
  ]
  async function direct(after: (level: string) => string[]) {
    const f = fixture()
    f.page.effortCommand = true
    const write = f.input.getMockImplementation()!
    let text = ''
    f.input.mockImplementation(async (params) => {
      const result = await write(params)
      if (params.action === 'command') text = params.text!
      if (params.action === 'submit' && text.startsWith('/effort ')) f.show(after(text.slice('/effort '.length)))
      return result
    })
    // 首次回读早于设置能力，等下一次回读带上。
    await vi.advanceTimersByTimeAsync(1200)
    return f
  }

  it.each([['high', undefined], ['max', 'this session only']])('点选 %s 只提交一条带档位的命令，按回执更新', async (level, note) => {
    const f = await direct((value) => receipt(value, note))
    expect(await f.run(f.chat.setModelOption('reported', { effort: level }))).toBe(true)
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.actions()).toEqual(['command', 'submit'])
    expect(f.input.mock.calls[0]?.[0].text).toBe('/effort ' + level)
    expect(f.state()).toMatchObject({ effort: level, error: null, picker: undefined, writable: true, sending: false })
    f.chat.dispose()
  })

  it('输入框先清空、回执稍后才画出时继续等待', async () => {
    const f = await direct((level) => {
      setTimeout(() => f.show(receipt(level)), 900)
      return prompt()
    })
    const selected = f.chat.setModelOption('reported', { effort: 'low' })
    await vi.advanceTimersByTimeAsync(600)
    expect(f.state()).toMatchObject({ sending: true, effort: undefined })
    await vi.advanceTimersByTimeAsync(1200)
    expect(await selected).toBe(true)
    expect(f.state()).toMatchObject({ effort: 'low', error: null })
    f.chat.dispose()
  })

  it.each(['环境变量覆盖', '回执档位不同'])('%s时不报成功，也不重发', async (reason) => {
    const f = await direct(() => reason === '回执档位不同' ? receipt('medium') : ['❯ /effort low',
      '  ⎿  Not applied: CLAUDE_CODE_EFFORT_LEVEL=high overrides effort this session, and low is session-only', ...prompt()])
    const selected = f.chat.setModelOption('reported', { effort: 'low' })
    await vi.advanceTimersByTimeAsync(7000)
    expect(await selected).toBe(false)
    expect(f.actions()).toEqual(['command', 'submit'])
    expect(f.state().effort).not.toBe('low')
    expect(f.state().error).toBeTruthy()
    f.chat.dispose()
  })

  it('CLI 要求重读历史时仍由用户确认', async () => {
    const f = await direct((level) => confirmation(false, level))
    expect(await f.run(f.chat.setModelOption('reported', { effort: 'low' }))).toBe(true)
    expect(f.actions()).toEqual(['command', 'submit'])
    expect(f.state().picker).toEqual({ kind: 'confirm', setting: 'effort', target: 'low' })
    const write = f.input.getMockImplementation()!
    f.input.mockImplementation(async (params) => {
      const result = await write(params)
      if (params.action === 'confirmSwitch') f.show(receipt('low'))
      return result
    })
    expect(await f.run(f.chat.pickCommand('confirm'))).toBe(true)
    expect(f.actions()).toEqual(['command', 'submit', 'confirmSwitch'])
    expect(f.state()).toMatchObject({ effort: 'low', error: null, picker: undefined })
    f.chat.dispose()
  })

  it('打开面板后选择其他档位，先退出面板再直接提交', async () => {
    const f = await direct((level) => receipt(level))
    await f.open()
    expect(f.state().picker).toMatchObject({ kind: 'effort', selected: 'high' })
    const selected = f.chat.pickCommand('low')
    await vi.advanceTimersByTimeAsync(4000)
    expect(await selected).toBe(true)
    expect(f.actions()).toEqual(['command', 'submit', 'cancelPicker', 'command', 'submit'])
    expect(f.state()).toMatchObject({ effort: 'low', error: null, picker: undefined })
    f.chat.dispose()
  })
})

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
    f.page.model = 'actual'
    await vi.advanceTimersByTimeAsync(1200)
    expect(await f.chat.pickCommand('confirm')).toBe(false)
    f.chat.dispose()
  })

  it.each([false, true])('切换成功后用只读命令核对新模型的档位（重读确认 %s）', async (confirmModel) => {
    const f = fixture('/model opus', true, slider, confirmModel)
    f.page.effortStatus = true
    f.page.effortRevision = 1
    f.page.effort = 'high'
    await f.open()
    if (confirmModel) {
      expect(f.actions()).toEqual(['command', 'submit'])
      expect(await f.run(f.chat.pickCommand('confirm'))).toBe(true)
    }
    expect(f.input.mock.calls.filter(([params]) => params.action === 'command').map(([params]) => params.text))
      .toEqual(['/model opus', '/effort status'])
    expect(f.actions()).toEqual(['command', 'submit', ...(confirmModel ? ['confirmSwitch'] : []), 'command', 'submit'])
    expect(f.state().effort).toBe('low')
    f.page.model = 'actual'
    f.page.effortRevision++
    f.page.effort = undefined
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state()).toMatchObject({ model: 'actual', effort: 'low' })
    f.page.revision = 'takeover'
    f.page.effortRevision++
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().effort).toBeUndefined()
    f.chat.dispose()
  })

  it('切换回执出来前已被原终端接管时不查询档位', async () => {
    const f = fixture('/model opus')
    f.page.effortStatus = true
    await f.open()
    f.page.revision = 'takeover'
    f.show(modelPrompt)
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.actions()).toEqual(['command', 'submit'])
    f.chat.dispose()
  })

  it('原终端接管后切回聊天，等稳定空提示符并只补查一次真实档位', async () => {
    const f = fixture()
    Object.assign(f.page, { effortStatus: true, effortRevision: 1, effort: 'high' })
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.state().effort).toBe('high')
    f.chat.setVisible?.(false)
    Object.assign(f.page, { effortRevision: 2, effort: undefined, revision: 'manual' })
    f.show(null)
    f.chat.setVisible?.(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.input).not.toHaveBeenCalled()
    f.show(['Claude Code v2.1.345', 'Opus 5.5 with high effort', ...prompt()])
    await vi.advanceTimersByTimeAsync(2500)
    expect(f.state().effort).toBe('low')
    expect(f.actions()).toEqual(['command', 'submit'])
    expect(f.input.mock.calls[0]?.[0].text).toBe('/effort status')
    f.chat.setVisible?.(false)
    f.chat.setVisible?.(true)
    await vi.advanceTimersByTimeAsync(6000)
    expect(f.state().effort).toBe('low')
    expect(f.actions()).toEqual(['command', 'submit'])
    f.chat.dispose()
  })

  it.each(['输入框有内容', '正在审批', '目标不支持', '画面恢复前再次接管', '队列中有消息'])('切回聊天时放弃补查档位（%s）', async (reason) => {
    const f = fixture()
    Object.assign(f.page, { effortStatus: true, effortRevision: 1, effort: 'high' })
    if (reason === '队列中有消息') f.page.status = { state: 'working', source: 'hook' }
    await vi.advanceTimersByTimeAsync(1200)
    if (reason === '队列中有消息') {
      expect(await f.chat.enqueue?.('未提交的排队消息')).toBe(true)
      f.page.status = { state: 'done', source: 'hook' }
    }
    f.chat.setVisible?.(false)
    Object.assign(f.page, { effortRevision: 2, effort: undefined, revision: 'manual' })
    if (reason === '输入框有内容') f.show(prompt('未发送的内容'))
    if (reason === '正在审批') f.page.status = { state: 'blocked', source: 'hook' }
    if (reason === '目标不支持') f.page.effortStatus = undefined
    if (reason === '画面恢复前再次接管') f.show(null)
    f.chat.setVisible?.(true)
    await vi.advanceTimersByTimeAsync(0)
    if (reason === '画面恢复前再次接管') {
      f.page.revision = 'new-input'
      f.show(prompt())
    }
    await vi.advanceTimersByTimeAsync(6000)
    expect(f.input).not.toHaveBeenCalled()
    expect(f.state().effort).toBeUndefined()
    if (reason === '队列中有消息') expect(f.state().queued).toEqual(['未提交的排队消息'])
    f.chat.dispose()
  })

  it('补查档位写入失败后不会轮询重发', async () => {
    const f = fixture()
    Object.assign(f.page, { effortStatus: true, effortRevision: 1, effort: 'high' })
    await vi.advanceTimersByTimeAsync(1200)
    f.chat.setVisible?.(false)
    Object.assign(f.page, { effortRevision: 2, effort: undefined, revision: 'manual' })
    f.input.mockRejectedValueOnce(new Error('offline'))
    f.chat.setVisible?.(true)
    await vi.advanceTimersByTimeAsync(9000)
    expect(f.actions()).toEqual(['command'])
    expect(f.state().effort).toBeUndefined()
    f.chat.dispose()
  })

  it('已显示过的同一档位仍可由本次查询重新确认', async () => {
    const f = fixture()
    Object.assign(f.page, { effortStatus: true, effortRevision: 1, effort: 'low' })
    f.show(effortStatusPrompt)
    await vi.advanceTimersByTimeAsync(1200)
    f.chat.setVisible?.(false)
    Object.assign(f.page, { effortRevision: 2, effort: undefined, revision: 'manual' })
    f.chat.setVisible?.(true)
    await vi.advanceTimersByTimeAsync(1200)
    expect(f.actions()).toEqual(['command', 'submit'])
    expect(f.state().effort).toBe('low')
    f.chat.dispose()
  })

  it('运行时禁止切换，正常结束后允许选择，取消时不提示切换成功', async () => {
    const f = fixture('/model opus')
    f.page.effortStatus = true
    f.page.status = { state: 'working', source: 'hook' }
    await vi.advanceTimersByTimeAsync(1200)
    expect(await f.chat.send('/model opus')).toBe(false)
    expect(await f.chat.setModelOption('reported', { effort: 'low' })).toBe(false)
    expect(f.input).not.toHaveBeenCalled()
    f.page.status = { state: 'done', source: 'hook' }
    await vi.advanceTimersByTimeAsync(1200)
    await f.open()
    expect(await f.run(f.chat.pickCommand('cancel'))).toBe(true)
    expect(f.actions()).toEqual(['command', 'submit', 'cancelPicker'])
    expect(f.state().items).toEqual([])
    expect(f.state().writable).toBe(true)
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
