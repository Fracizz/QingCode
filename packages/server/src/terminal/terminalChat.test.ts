import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TermAgentStatus, TerminalChatInputParams } from '@qn/protocol'
import { ClaudeTerminalChat, parseChatInput } from './terminalChat'

const effort = [
  '▔'.repeat(80), 'Effort', 'Faster                    Smarter',
  '──────────▲─────  Ultracode off', 'low  medium high xhigh max   tab to toggle',
  '←/→ to adjust · s to use this session only · enter to save · esc to cancel',
].join('\r\n')
function confirm(model: boolean) {
  const target = model ? 'deepseek-v4-flash[1m]' : 'medium'
  return [
    '▔'.repeat(80), model ? 'Switch model?' : 'Change effort level?',
    'Your next response will be slower and use more tokens',
    'This conversation is cached for the current ' + (model ? 'model.' : 'effort level.'),
    'Switching to ' + target + ' means the full history gets re-read.',
    '❯ 1. Yes, switch to ' + target, '2. No, go back', 'enter to confirm · esc to cancel',
  ].join('\r\n')
}

function setup(command: string, fastModeCommand = false, sideQuestion = false, effortStatus = false) {
  const chat = new ClaudeTerminalChat(undefined, fastModeCommand, false, sideQuestion, false, effortStatus)
  const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
  chat.hook({ name: 'SessionStart', sessionId })
  const written: string[] = []
  const send = (action: TerminalChatInputParams['action'], patch: Partial<TerminalChatInputParams> = {},
    status: TermAgentStatus = { source: 'hook', state: 'idle' }) => chat.input(parseChatInput({
      termId: 'term-1', sessionId, action, sendId: 'owner', revision: chat.revision, ...patch,
    }), status, (bytes) => written.push(bytes.toString()))
  send('command', { text: command })
  send('submit')
  return { send, written, chat, sessionId }
}

afterEach(() => vi.useRealTimers())

it('只允许支持快速模式的终端发送明确的开关命令，接管后清空状态', () => {
  vi.useFakeTimers()
  expect(() => setup('/fast on')).toThrow()
  expect(() => setup('/fast', true)).toThrow()
  expect(() => setup('/fast on\n/logout', true)).toThrow()
  const { chat, send, written } = setup('/fast on', true)
  expect(written).toEqual(['\x1b[200~/fast on\x1b[201~', '\r'])
  const reported = { enabled: true, at: Date.now() }
  expect(chat.currentFastMode(reported)).toBe(true)
  vi.advanceTimersByTime(50)
  send('command', { text: '/fast off' })
  send('submit')
  expect(chat.currentFastMode(reported)).toBeUndefined()
  expect(chat.currentFastMode({ enabled: false, at: Date.now() })).toBe(false)
  chat.takeOver()
  expect(chat.currentFastMode()).toBeUndefined()
})

describe('Claude 会话级思考强度', () => {
  it('只在支持查询且 Hook 确认空闲时接受只读档位命令', () => {
    expect(() => setup('/effort status')).toThrow()
    const { send, written } = setup('/effort status', false, false, true)
    expect(written).toEqual(['\x1b[200~/effort status\x1b[201~', '\r'])
    expect(() => send('command', { text: '/effort status' }, { source: 'output', state: 'idle' })).toThrow()
    send('command', { text: '/effort status' })
    expect(() => send('submit', {}, { source: 'hook', state: 'blocked' })).toThrow()
    expect(written).toHaveLength(3)
  })

  it('直接提交档位只接受固定档位和 Hook 确认的空闲，之后只能回应重读历史确认', () => {
    for (const text of ['/effort auto', '/effort ultracode', '/effort high low', '/effort high\n/logout']) {
      expect(() => setup(text)).toThrow()
    }
    const { chat, send, written } = setup('/effort medium')
    expect(written).toEqual(['\x1b[200~/effort medium\x1b[201~', '\r'])
    expect(() => send('confirmSwitch')).toThrow()
    chat.output(confirm(false))
    expect(() => send('effortLeft')).toThrow()
    send('confirmSwitch')
    expect(written.slice(2)).toEqual(['1'])
    expect(() => send('command', { text: '/effort low' }, { source: 'output', state: 'idle' })).toThrow()
  })

  it.each(['', '❯ 1. Yes'])('2.1.353 首次打开面板后顺带重画版本横幅，仍可操作面板 %s', (extra) => {
    const { chat, send, written } = setup('/effort')
    chat.output(effort + '\x1b[2;2H▐▛███▛█\x1b[3CClaude\x1b[1CCode\x1b[1Cv2.1.353\r\n▝▜██████▀\x1b[2COpus\x1b[1C5.5 with high effort · Claude Max' + extra)
    if (extra) expect(() => send('cancelPicker')).toThrow()
    else send('cancelPicker')
    expect(written.slice(2)).toEqual(extra ? [] : ['\x1b'])
  })

  it('切模型清空旧档位，新模型的 Hook 优先于延迟到达的历史回执', () => {
    vi.useFakeTimers()
    const chat = new ClaudeTerminalChat()
    const sessionId = 'main'
    chat.hook({ name: 'SessionStart', sessionId, model: 'opus' })
    const old = { level: 'high', at: Date.now() }
    chat.currentEffort(old)
    const revision = chat.effortRevision
    chat.currentEffort(old)
    expect(chat.effortRevision).toBe(revision)
    vi.advanceTimersByTime(50)
    chat.currentModel({ id: 'sonnet', at: Date.now() })
    expect(chat.currentEffort(old)).toBeUndefined()
    vi.advanceTimersByTime(50)
    chat.hook({ name: 'Stop', sessionId, effort: 'medium' })
    chat.currentModel({ id: 'claude-sonnet-5-5', at: Date.now() - 10 })
    expect(chat.currentEffort(old)).toBe('medium')
  })

  it('会话未上报模型时给出启动参数，收到真实上报后不再沿用', () => {
    const chat = new ClaudeTerminalChat(undefined, false, false, false, false, false, false, 'default')
    expect(chat.launchModelHint).toBe('default')
    expect(chat.currentModel()).toBeUndefined()
    chat.currentModel({ id: 'opus', at: Date.now() })
    expect(chat.launchModelHint).toBeUndefined()
    // /clear 后换新会话，上报的模型作废，也不能回到启动参数。
    chat.hook({ name: 'SessionEnd', reason: 'clear' })
    expect(chat.currentModel()).toBeUndefined()
    expect(chat.launchModelHint).toBeUndefined()
  })

  it('预热的 CLI 换到历史会话后不再沿用启动参数，模型未知时只查一次会话记录', () => {
    const chat = new ClaudeTerminalChat(undefined, false, false, false, false, false, false, 'default')
    chat.hook({ name: 'SessionStart', sessionId: 'blank', source: 'startup' })
    expect(chat.launchModelHint).toBe('default')
    expect(chat.claimModelLookup()).toBe(false)
    chat.hook({ name: 'SessionEnd', sessionId: 'blank', reason: 'resume' })
    chat.hook({ name: 'SessionStart', sessionId: 'history', source: 'resume' })
    expect(chat.launchModelHint).toBeUndefined()
    expect(chat.claimModelLookup()).toBe(true)
    expect(chat.claimModelLookup()).toBe(false)
    chat.currentModel({ id: 'opus', at: 1 })
    expect(chat.currentModel()).toBe('opus')
  })

  it('只接受本次启动的新回执，主会话正常问答、子任务和滞后分页不能回退强度', () => {
    vi.useFakeTimers()
    const { chat, sessionId } = setup('/effort')
    const old = { level: 'low', at: Date.now() - 1 }
    expect(chat.currentEffort(old)).toBeUndefined()
    vi.advanceTimersByTime(100)
    expect(chat.currentEffort({ level: 'high', at: Date.now() })).toBe('high')
    vi.advanceTimersByTime(100)
    chat.hook({ name: 'UserPromptSubmit', sessionId })
    chat.hook({ name: 'SessionStart', sessionId: 'sub', agentId: 'task' })
    chat.hook({ name: 'Stop', sessionId })
    expect(chat.currentEffort()).toBe('high')
    expect(chat.currentEffort(old)).toBe('high')
  })

  it.each(['接管', '恢复', '切会话', '退出'])('%s 使之前的回执失效', (reason) => {
    vi.useFakeTimers()
    const { chat, sessionId } = setup('/effort')
    const old = { level: 'medium', at: Date.now() }
    expect(chat.currentEffort(old)).toBe('medium')
    vi.advanceTimersByTime(100)
    if (reason === '接管') chat.takeOver()
    if (reason === '恢复') {
      chat.hook({ name: 'SessionEnd', reason: 'resume', sessionId })
      chat.hook({ name: 'SessionStart', sessionId })
    }
    if (reason === '切会话') chat.hook({ name: 'UserPromptSubmit', sessionId: 'other' })
    if (reason === '退出') chat.exit()
    expect(chat.currentEffort(old)).toBeUndefined()
    if (!chat.ended) expect(chat.currentEffort({ level: 'high', at: Date.now() })).toBe('high')
  })

  // 2.1.347 实际输出：标记画在输入框上方，前后是光标移动和颜色序列，随后可能被额度提示占位。
  const badge = (level: string) => `\x1b[102X\x1b[37m\x1b[2m\x1b[102C${level === 'xhigh' ? '◉' : '●'} ${level} · /effort\x1b[m  \x1b[37m\r\n`

  it.each(['标记先到', 'SessionStart 先到'])('启动画面的档位标记记为本次启动的档位（%s），分块到达也能识别', (order) => {
    const chat = new ClaudeTerminalChat()
    const sessionId = 'main'
    if (order === 'SessionStart 先到') chat.hook({ name: 'SessionStart', sessionId, model: 'claude-opus-5' })
    const text = 'Opus 5 · Claude Max\r\n' + badge('xhigh') + '─'.repeat(20)
    chat.output(text.slice(0, 40))
    chat.output(text.slice(40))
    if (order === '标记先到') chat.hook({ name: 'SessionStart', sessionId, model: 'claude-opus-5' })
    expect(chat.currentEffort()).toBe('xhigh')
    // 提示语占位或客户端稍后才读取，都沿用已识别的档位。
    chat.output('\x1b[57CYou\'ve used 92% of your weekly limit\r\n')
    chat.hook({ name: 'UserPromptSubmit', sessionId })
    chat.hook({ name: 'Stop', sessionId })
    expect(chat.currentEffort()).toBe('xhigh')
  })

  it.each(['聊天输入', '接管', '提交', '切换会话'])('%s后不再把输出当成启动标记', (reason) => {
    const chat = new ClaudeTerminalChat()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    chat.hook({ name: 'SessionStart', sessionId })
    if (reason === '聊天输入') {
      chat.input(parseChatInput({ termId: 'term-1', sessionId, action: 'paste', text: '你好', sendId: 'owner', revision: chat.revision }),
        { source: 'hook', state: 'idle' }, () => {})
    }
    if (reason === '接管') chat.takeOver()
    if (reason === '提交') chat.hook({ name: 'UserPromptSubmit', sessionId })
    if (reason === '切换会话') chat.hook({ name: 'SessionStart', sessionId: 'next' })
    const revision = chat.effortRevision
    chat.output('● Here is the badge text:\r\n' + badge('high'))
    expect(chat.effortRevision).toBe(revision)
    expect(chat.currentEffort()).toBeUndefined()
  })

  it('正文中的同样文字不算标记', () => {
    const chat = new ClaudeTerminalChat()
    chat.hook({ name: 'SessionStart', sessionId: 'main' })
    chat.output('  说明：● high · /effort 表示当前档位\r\n')
    expect(chat.currentEffort()).toBeUndefined()
  })
})

describe('Claude 命令面板输入保护', () => {
  const narrowBorder = '▔'.repeat(45)
  const high = '‹high›~1.5xtheestimatedcostofmedium(thedefault)'
  const medium = '‹medium›Thedefaulteffortforthismodel'
  const narrowKeys = 'Ultracodeofftabtotoggle←/→toadjust·stousethissessiononly·entertosave·esctocancel'

  it('45 列长对话切到默认档，标题随折行变化下移而底栏未重绘，仍能提交本次会话', () => {
    const { chat, send, written } = setup('/effort')
    chat.output(narrowBorder + 'Effort' + high + narrowKeys)
    send('effortLeft')
    chat.output('extensivetestinganddocumentation' + narrowBorder + 'Effort' + medium)
    send('effortSession')
    expect(written.slice(2)).toEqual(['\x1b[D', 's'])
    chat.output(confirm(false))
    send('confirmSwitch')
    expect(written.slice(2)).toEqual(['\x1b[D', 's', '1'])
  })

  it('窄屏从默认档移回高，只有新的标题、档位和折行费用说明', () => {
    const { chat, send, written } = setup('/effort')
    chat.output(narrowBorder + 'Effort' + medium + narrowKeys)
    send('effortRight')
    chat.output(narrowBorder + 'Effort' + high)
    send('effortSession')
    expect(written.slice(2)).toEqual(['\x1b[C', 's'])
  })

  it('从超高连续降到中，高档复用一侧尖括号，默认档复用底栏', () => {
    const { chat, send, written } = setup('/effort')
    chat.output(narrowBorder + 'Effort' + high.replace('high', 'xhigh') + narrowKeys)
    send('effortLeft')
    chat.output('high›')
    send('effortLeft')
    chat.output(narrowBorder + 'Effort' + medium)
    send('effortSession')
    expect(written.slice(2)).toEqual(['\x1b[D', '\x1b[D', 's'])
  })

  it('未核对初始菜单时只收到标题、档位和说明不能保存', () => {
    const { chat, send, written } = setup('/effort')
    chat.output(narrowBorder + 'Effort' + medium)
    expect(() => send('effortSession')).toThrow()
    expect(written).toHaveLength(2)
  })

  it.each([medium + '❯1.Yes', medium + 'Allow access?', '‹medium›', high, '‹low›Thedefaulteffortforthismodel'])(
    '无底栏的重绘必须与上一步方向和说明相符 %s', (frame) => {
      const { chat, send, written } = setup('/effort')
      chat.output(narrowBorder + 'Effort' + high + narrowKeys)
      send('effortLeft')
      chat.output(narrowBorder + 'Effort' + frame)
      expect(() => send('effortSession')).toThrow()
      expect(written).toHaveLength(3)
    },
  )

  it('每步只写固定按键，等待局部重绘，强度只保存本次会话，再次确认需要对应提示', () => {
    const { chat, send, written } = setup('/effort')
    expect(() => send('effortLeft')).toThrow()
    chat.output(effort)
    expect(() => send('confirmSwitch')).toThrow()
    expect(() => send('effortLeft', { text: 'x' })).toThrow()
    expect(() => send('effortSession', { sendId: 'other' })).toThrow()
    const revision = chat.revision
    send('effortLeft')
    expect(() => send('effortRight')).toThrow()
    const delta = Buffer.from('\x1b(B\x0f\x1b[H\r\x1b[37C\x1b[35B▲\x1b[48G─\x1b[40;1H')
    const split = delta.indexOf('▲') + 1
    chat.output(delta.subarray(0, split))
    chat.output(delta.subarray(split))
    expect(() => send('effortRight', { revision })).toThrow()
    send('effortRight')
    chat.output('─▲')
    send('effortSession')
    expect(() => send('confirmSwitch')).toThrow()
    chat.output(confirm(false).replace('Change effort', 'Changeffort'))
    expect(() => send('effortSession')).toThrow()
    send('confirmSwitch')
    expect(() => send('confirmSwitch')).toThrow()
    expect(written.slice(2)).toEqual(['\x1b[D', '\x1b[C', 's', '1'])
    expect(chat.acceptsNewInput).toBe(true)
  })

  it('2.1.340 的 Tab、Enter、Esc 按键提示也须完整核对面板和二次确认', () => {
    const { chat, send, written } = setup('/effort')
    const legacy = (text: string) => text.replace('tab to', 'Tab to').replace('enter to', 'Enter to').replace('esc to', 'Esc to')
    chat.output(legacy(effort))
    send('effortSession')
    chat.output(legacy(confirm(false)))
    send('confirmSwitch')
    expect(written.slice(2)).toEqual(['s', '1'])
  })

  it('费用估算随滑块局部重绘，必须仍有档位标记才能继续', () => {
    const { chat, send, written } = setup('/effort')
    chat.output(effort.replace('←/→', '~1.9x the estimated cost of medium (the default)\r\n←/→'))
    send('effortRight')
    chat.output('─▲\x1b[2B2.3')
    send('effortLeft')
    chat.output('▲─\r\n~1.9x the estimated cost of medium (the default)')
    send('effortLeft')
    chat.output('1.0')
    expect(() => send('effortSession')).toThrow()
    expect(written.slice(2)).toEqual(['\x1b[C', '\x1b[D', '\x1b[D'])
  })

  it('2.1.345 宽屏 ConPTY 跳过费用说明里的相同字母，仍可连续切到 xhigh', () => {
    const { chat, send, written } = setup('/effort')
    chat.output(effort)
    send('effortRight')
    // 实测 medium → high：说明里与上一帧相同的 e、a 被移列代替。
    chat.output('\x1b[37m\x1b[2m\x1b[34;30H─\x1b[m\x1b[1m\x1b[9C▲\x1b[37m\x1b[22m\x1b[2m\x1b[35;28Hmedium\x1b[94m\x1b[22m\x1b[1m\x1b[5Chigh' +
      '\x1b[37m\x1b[22m\x1b[2m\x1b[37;27H~1.5x the \x1b[1Cstim\x1b[1Cted\x1b[1Ccost of medium (the default)\x1b[m')
    send('effortRight')
    // high → xhigh 只重绘倍率数字，随后是档位名的闪烁动画。
    chat.output('\x1b[37m\x1b[2m\x1b[34;40H─\x1b[m\x1b[1m\x1b[9C▲\x1b[37m\x1b[22m\x1b[2m\x1b[35;39Hhigh\x1b[95m\x1b[22m\x1b[1m\x1b[5Cxhigh' +
      '\x1b[37m\x1b[22m\x1b[2m\x1b[37;28H2\x1b[m\x1b[38;2;208;180;255m\x1b[1m\x1b[35;48Hx\x1b[m\x1b[95m\x1b[1m\bx\x1b[38;2;208;180;255mh\x1b[m')
    send('effortSession')
    expect(written.slice(2)).toEqual(['\x1b[C', '\x1b[C', 's'])
  })

  it.each(['─▲1.9', '─▲~1.9x the estimated cost of medium (the default)❯', '─▲Allow access?'])(
    '无费用说明的面板不接受夹杂数字或其他提示的局部重绘 %s', (redraw) => {
      const { chat, send, written } = setup('/effort')
      chat.output(effort)
      send('effortLeft')
      chat.output(redraw)
      expect(() => send('effortSession')).toThrow()
      expect(written).toHaveLength(3)
    },
  )

  it('WinDev 2.1.345 重画相邻标签、默认档说明、最高档警告和动画后能逐档保存', () => {
    const { chat, send, written } = setup('/effort')
    chat.output(effort.replace('←/→', '~1.9x the estimated cost of medium (the default)\r\n←/→'))
    send('effortRight')
    chat.output('─▲highxhigh35ig\bgh\bh')
    send('effortRight')
    chat.output('─▲xhighmaxMayuseexcessivetokensresultinginlongrsponsetimesoroverthinking.' +
      'Usesparinglyforthehardesttasks.(~10.2x)enertousethisessiononly·esctocancelmaxmaxmax')
    send('effortLeft')
    chat.output('▲─xhighmax~3.5xtheestimatedcostofmdium(thedefault)sousethissesiononly·entertosave·esctocancelgh\bh')
    send('effortLeft')
    chat.output('\bih▲─highxhigh19')
    send('effortLeft')
    chat.output('▲─mediumhighThdefulteffortforthismodel')
    send('effortLeft')
    chat.output('▲─lowmedium~0.9xthestimtedcostofmedium(thedefault)')
    send('effortSession')
    expect(written.slice(2)).toEqual(['\x1b[C', '\x1b[C', '\x1b[D', '\x1b[D', '\x1b[D', '\x1b[D', 's'])
  })

  it('45 列从低经默认档切到超高，费用说明省略同位字符后仍能核对倍率动画', () => {
    const { chat, send, written } = setup('/effort')
    chat.output('▔'.repeat(45) + 'Effortlow›~0.7xthestimatedcostofmedium(hedefault)' +
      'Ultracodeofftabtotoggle←/→toadjust·stousethissessiononly·entertosave·escancl')
    send('effortRight')
    chat.output('‹medium›Thedfaulteffortforthismodel')
    send('effortRight')
    chat.output('‹high›~1.5xthestimatedcostofmedium(thedefault)')
    send('effortRight')
    chat.output('‹xhigh2xh\bhi\bih\bh')
    send('effortSession')
    expect(written.slice(2)).toEqual(['\x1b[C', '\x1b[C', '\x1b[C', 's'])
  })

  it.each(['', '❯ 1. Yes', 'Allow access?'])('45 列退出最高档时底栏与费用说明均有缺字，拒绝额外内容 %s', (extra) => {
    const { chat, send, written } = setup('/effort')
    chat.output('▔'.repeat(45) + 'Effort‹maxMayuseexcessivetokensresultinginlongresponsetimesoroverthinking.' +
      'Usesparinglyforthehardesttasks.(~5.2x)Ultracodeofftabtotoggle←/→toadjust·entertousethissessiononly·esctocancel')
    send('effortLeft')
    chat.output('▔'.repeat(45) + 'Effort‹xhigh›~2.5xtheestimatedcostofmedum(thdefault)' + extra +
      'sousethissesionntertosave·esctocancelih\bh')
    if (extra) {
      expect(() => send('effortLeft')).toThrow()
      expect(written.slice(2)).toEqual(['\x1b[D'])
    } else {
      send('effortLeft')
      expect(written.slice(2)).toEqual(['\x1b[D', '\x1b[D'])
    }
  })

  it('窄屏取消重读确认后回到档位菜单，同一发送者可以继续取消一次', () => {
    const { chat, send, written } = setup('/effort')
    const narrow = '▔▔▔▔▔▔▔▔\rEffort\r‹ high ›\r←/→ to adjust · s to use this session\ronly · enter to save · esc to cancel'
    chat.output('\x1b(B\x0fEffortFasterSmarter────────────────────▲─────────────────────lowmdiumhighxhighmax' +
      'Ultracodeofftabtotoggle←/→toadjust·stousethissessiononly·entertosave·esctocancel')
    send('effortSession')
    chat.output(confirm(false))
    send('cancelPicker')
    expect(() => send('cancelPicker')).toThrow()
    chat.output(narrow)
    send('cancelPicker')
    chat.output(narrow)
    expect(() => send('cancelPicker')).toThrow()
    expect(written.slice(2)).toEqual(['s', '\x1b', '\x1b'])
  })

  it('42 列在最高档往返时只重绘一侧尖括号和底栏片段，仍按会话级操作', () => {
    const { chat, send, written } = setup('/effort')
    chat.output('────────\rEffort\r‹ high ›\r←/→ to adjust · s to use this session only · enter to save · esc to cancel')
    send('effortRight')
    chat.output('xhigh›')
    send('effortRight')
    chat.output('Efort‹maxMayuseexcessivetokensresultinginlongresponsetimesoroverthinking.' +
      'Usesparinglyforthehardesttasks.enertousethisessiononly·ectocanel')
    send('effortLeft')
    chat.output('Effort‹xhigh›sousethissesiononly·entertoave·estocancel')
    send('effortLeft')
    chat.output('high›')
    send('effortSession')
    expect(written.slice(2)).toEqual(['\x1b[C', '\x1b[C', '\x1b[D', '\x1b[D', 's'])
  })

  it('37×37 高降至中，确认框标题和底栏均复用上一个面板的字符', () => {
    const { chat, written, send } = setup('/effort')
    chat.output(effort)
    send('effortSession')
    chat.output('hageeftlevel?YournextresponsewillbeslowerandusemoretokensThisconversationiscachedforthecurrent' +
      'effortlevel.Switchingtomediummeansthefullhistorygetsre-read.❯1.Yes,switchtomedium2.No,gobackntertoconfirm·esctocancel')
    send('confirmSwitch')
    expect(written.slice(2)).toEqual(['s', '1'])
  })

  it.each([
    ['115 列', 'gets re-read', 'gts re-read'],
    ['46 列', 'Switch model?', 'Switch modl?'],
    ['37 列', 'deepseek-v4-flash[1m]', 'deepseek-v4-flah[1m]'],
  ])('终端 %s 局部重绘省略原屏同位字符，选项和底栏完整时可取消', (_, full, redraw) => {
    const { chat, written, send } = setup('/model opus')
    chat.output(confirm(true).replace(full, redraw))
    send('cancelPicker')
    expect(written.slice(2)).toEqual(['\x1b'])
  })

  it('边框没有重绘、确认框重画过一次时仍可确认切换模型', () => {
    const { chat, written, send } = setup('/model opus')
    const dialog = confirm(true).replace(/▔+/u, 'Worked for 8s')
    chat.output(dialog + '\r\n' + dialog)
    send('confirmSwitch')
    expect(written.slice(2)).toEqual(['1'])
  })

  it('命令面板写过按键后，同一确认框不能再从聊天卡片作答', () => {
    const chat = new ClaudeTerminalChat(undefined, false, false, false, true)
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    chat.hook({ name: 'SessionStart', sessionId })
    const written: string[] = []
    const status: TermAgentStatus = { source: 'hook', state: 'idle' }
    const send = (action: TerminalChatInputParams['action'], patch: Partial<TerminalChatInputParams> = {}) => chat.input(parseChatInput({
      termId: 'term-1', sessionId, action, sendId: 'owner', revision: chat.revision, ...patch }), status, (bytes) => written.push(bytes.toString()), 9)
    send('command', { text: '/model opus' })
    send('submit')
    chat.output(confirm(true))
    expect(chat.decision!.current(status, 9)).toEqual({ kind: 'menu', seq: 9 })
    send('confirmSwitch')
    expect(chat.decision!.current(status, 10)).toBeUndefined()
    expect(() => send('respond', { text: '1', decisionSeq: 9 })).toThrow()
    expect(written.slice(2)).toEqual(['1'])
  })

  it('模型确认需要命令、选项、状态和用户动作一致，分块输出完整后只写一次数字', () => {
    const { chat, written, send } = setup('/model opus')
    const dialog = confirm(true).replace('Switch model?', 'Switch\x1b[10Gmodel?')
    chat.output(dialog.slice(0, -5))
    expect(() => send('confirmSwitch')).toThrow()
    chat.output(dialog.slice(-5))
    expect(() => send('effortSession')).toThrow()
    expect(() => send('confirmSwitch', {}, { source: 'output', state: 'idle' })).toThrow()
    expect(() => send('confirmSwitch', {}, { source: 'hook', state: 'blocked' })).toThrow()
    expect(() => send('confirmSwitch', { text: '\r' })).toThrow()
    send('confirmSwitch', {}, { source: 'hook', state: 'done' })
    expect(() => send('confirmSwitch')).toThrow()
    expect(written.slice(2)).toEqual(['1'])
  })

  it.each([
    ['/model', confirm(true)], ['/permissions', confirm(true)], ['/effort', confirm(true)],
    ['/model opus', confirm(false)], ['/model opus', confirm(true) + '\r❯ '],
    ['/model opus', confirm(true).replace('Yes, switch to', 'Yes, allow access to')],
    ['/model opus', confirm(true).replace('conversation', 'approval')],
    ['/model opus', confirm(true).replace('Yes, switch to', 'Yes, swtch to')],
    ['/model opus', confirm(true).replace('enter to confirm', 'enter to approve')],
    ['/model opus', confirm(true).replace('enter to confirm', 'to confirm')],
    ['/model opus', confirm(true).replace('Switch model?', 'Change effort level?')],
    ['/model opus', '⎿ Set model to Opus\r❯ '], ['/effort', effort + '\r⎿ Cancelled\r❯ '],
  ])('命令 %s 无匹配面板或已返回输入框时拒绝操作', (command, output) => {
    const { chat, send, written } = setup(command)
    chat.output(output)
    expect(() => send('cancelPicker')).toThrow()
    expect(() => send('confirmSwitch')).toThrow()
    expect(() => send('effortSession')).toThrow()
    expect(written).toHaveLength(2)
  })

  it.each(['超时', '接管', '审批', '切会话', '退出', '新命令'])('%s 后即使继续显示旧面板和使用最新版本也不能追发', (reason) => {
    vi.useFakeTimers()
    const { chat, send, sessionId } = setup('/model sonnet')
    if (reason === '超时') vi.advanceTimersByTime(120_000)
    if (reason === '接管') chat.invalidate()
    if (reason === '审批') chat.hook({ name: 'PermissionRequest', sessionId, agentId: 'sub' })
    if (reason === '切会话') chat.hook({ name: 'SessionStart', sessionId: 'other' })
    if (reason === '退出') chat.output('\x1b]777;qn-claude-exit\x07')
    if (reason === '新命令') send('command', { text: '/help' })
    chat.output(confirm(true))
    expect(() => send('confirmSwitch')).toThrow()
  })
})

it('仅允许空闲主会话打开 /rewind，拒绝附加选择、二次提交和代答审批', () => {
  expect(() => setup('/rewind 1')).toThrow()
  expect(() => setup('/rewind\n1')).toThrow()
  const { send, written, chat } = setup('/rewind')
  expect(chat.acceptsNewInput).toBe(true)
  expect(() => send('submit')).toThrow()
  expect(() => send('confirmSwitch')).toThrow()
  expect(() => send('command', { text: '/rewind' }, { state: 'blocked', source: 'hook' })).toThrow()
  expect(() => send('command', { text: '/rewind' }, { state: 'done', source: 'output' })).toThrow()
  expect(written).toEqual(['\x1b[200~/rewind\x1b[201~', '\r'])
})

it('临时提问受版本、单行正文和主会话 Hook 约束，只有发起方能关闭当前面板一次', () => {
  const question = '/btw 什么季节？'
  expect(() => setup(question)).toThrow()
  for (const bad of ['/btw', '/btw  ', '/btw /login', '/btw !pwd', '/btw ok\n/rewind', '/btw hi\u2028there', '/btw ' + 'a'.repeat(2049)]) {
    expect(() => setup(bad, false, true)).toThrow()
  }
  const { chat, send, written } = setup(question, false, true)
  expect(() => send('cancelPicker')).toThrow()
  chat.output('▔'.repeat(32) + '\r\n  /btw 什么季节？\r\n    春天\r\n  c to copy · f to fork · esc to close')
  expect(() => send('cancelPicker', { sendId: 'other' })).toThrow()
  expect(() => send('cancelPicker', {}, { source: 'hook', state: 'blocked', kind: 'permission' })).toThrow()
  expect(() => send('confirmSwitch')).toThrow()
  send('cancelPicker')
  expect(() => send('cancelPicker')).toThrow()
  expect(() => send('command', { text: question }, { source: 'output', state: 'done' })).toThrow()
  expect(written).toEqual(['\x1b[200~' + question + '\x1b[201~', '\r', '\x1b'])
})

it('临时提问被接管或遇到其他菜单时禁止关闭', () => {
  const { chat, send } = setup('/btw 问题', false, true)
  chat.output('▔▔▔▔ /btw 问题 ❯ 1. Yes 2. No esc to close')
  expect(() => send('cancelPicker')).toThrow()
  chat.output('▔▔▔▔ /btw 问题 esc to close')
  chat.takeOver()
  expect(() => send('cancelPicker')).toThrow()
})

describe('聊天提交回执与输入归属', () => {
  const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
  function ready() {
    vi.useFakeTimers()
    const chat = new ClaudeTerminalChat(undefined, false, true)
    chat.hook({ name: 'SessionStart', sessionId })
    const send = (action: TerminalChatInputParams['action'], patch: Partial<TerminalChatInputParams> = {},
      status: TermAgentStatus = { source: 'hook', state: 'idle' }, revision = chat.revision) => chat.input(parseChatInput({
      termId: 'term-1', sessionId, action, sendId: 'mine', revision, ...patch,
    }), status, () => {})
    return { chat, send }
  }

  it.each([
    ['子任务审批', { name: 'PermissionRequest', sessionId, agentId: 'task' }],
    ['空闲通知', { name: 'Notification', sessionId, notificationType: 'idle_prompt' }],
    ['上一轮迟到的 Stop', { name: 'Stop', sessionId }],
  ] as const)('回车写出后 %s 先到，不吞掉本次提交的回执', (_, event) => {
    const { chat, send } = ready()
    send('paste', { text: '继续' })
    send('submit')
    chat.hook(event)
    expect(chat.acceptsNewInput).toBe(false)
    chat.hook({ name: 'UserPromptSubmit', sessionId })
    expect(chat.submitted).toBe('mine')
  })

  it.each(['SessionStart', 'UserPromptSubmit'] as const)('结束原因不明但 CLI 仍在运行时，收到 %s 后恢复聊天，进程退出后不恢复', (name) => {
    const { chat, send } = ready()
    chat.hook({ name: 'SessionEnd', sessionId, reason: 'other' })
    expect(() => send('paste', { text: '继续' })).toThrow()
    chat.hook({ name, sessionId })
    expect(chat).toMatchObject({ ended: false, confirmed: sessionId })
    expect(() => send('paste', { text: '继续' })).not.toThrow()
    chat.exit()
    chat.hook({ name, sessionId })
    expect(chat.ended).toBe(true)
  })

  it.each(['\r', 'x\r', '\x1b', '\x03'])('用户在终端按回车或控制键 %j 时作废待确认的提交', (keys) => {
    const { chat, send } = ready()
    send('paste', { text: '继续' })
    send('submit')
    chat.takeOver(keys)
    chat.hook({ name: 'UserPromptSubmit', sessionId })
    expect(chat.submitted).toBeUndefined()
  })

  it('回车写出后用户紧接着在终端打下一句，仍确认本次提交，打的字按手写草稿保留', () => {
    vi.useFakeTimers()
    const chat = new ClaudeTerminalChat(undefined, false, true, false, false, false, true)
    chat.hook({ name: 'SessionStart', sessionId })
    const send = (action: TerminalChatInputParams['action'], text?: string) => chat.input(parseChatInput({
      termId: 'term-1', sessionId, action, sendId: 'mine', revision: chat.revision, text,
    }), { source: 'hook', state: 'idle' }, () => {})
    send('paste', '继续')
    send('submit')
    chat.takeOver('下')
    chat.takeOver('\x7f')
    expect(chat.acceptsNewInput).toBe(false)
    chat.hook({ name: 'UserPromptSubmit', sessionId })
    expect(chat.submitted).toBe('mine')
    expect(chat.acceptsNewInput).toBe(true)
    expect(chat.canClearSentPrompt).toBe(false)

    // 打的字随后由用户自己发出，不再算聊天的提交。
    chat.takeOver('\r')
    chat.hook({ name: 'UserPromptSubmit', sessionId })
    expect(chat.submitted).toBeUndefined()
    expect(chat.canClearSentPrompt).toBe(true)
  })

  it('CLI 没收下回车或粘贴后断线时，待确认的提交和输入归属到期释放', () => {
    const { chat, send } = ready()
    send('paste', { text: '结尾是反斜杠\\' })
    send('submit')
    vi.advanceTimersByTime(19_000)
    chat.releaseStale()
    expect(chat.acceptsNewInput).toBe(false)
    vi.advanceTimersByTime(1_000)
    const before = chat.revision
    chat.releaseStale()
    expect(chat.acceptsNewInput).toBe(true)
    expect(chat.canUpgrade).toBe(false)
    expect(chat.revision).not.toBe(before)

    send('paste', { text: '另一端粘贴后断线' })
    expect(chat.acceptsNewInput).toBe(false)
    vi.advanceTimersByTime(30_000)
    chat.releaseStale()
    expect(chat.acceptsNewInput).toBe(true)
    expect(chat.canUpgrade).toBe(false)
    expect(() => send('submit')).toThrow()
    chat.hook({ name: 'UserPromptSubmit', sessionId })
    chat.hook({ name: 'Stop', sessionId })
    expect(chat.canUpgrade).toBe(true)
  })

  it('同一轮的工具调用不换输入版本，停止不受刚换过的版本影响', () => {
    const { chat, send } = ready()
    chat.hook({ name: 'UserPromptSubmit', sessionId })
    const working = { source: 'hook', state: 'working' } as const
    const revision = chat.revision
    chat.hook({ name: 'PreToolUse', sessionId, toolName: 'Bash' })
    chat.hook({ name: 'PostToolUse', sessionId, toolName: 'Bash' })
    chat.hook({ name: 'Notification', sessionId, notificationType: 'idle_prompt' })
    expect(chat.revision).toBe(revision)
    chat.hook({ name: 'PermissionRequest', sessionId, toolName: 'Bash' })
    expect(chat.revision).not.toBe(revision)
    expect(() => send('stop', {}, working, revision)).not.toThrow()
    expect(() => send('paste', { text: '旧版本' }, { source: 'hook', state: 'idle' }, revision)).toThrow()
  })

  it('在终端打普通文字不清空已知档位，斜杠命令和组合键才失效', () => {
    const { chat } = ready()
    expect(chat.currentEffort({ level: 'high', at: Date.now() })).toBe('high')
    chat.takeOver('继续\r')
    expect(chat.currentEffort()).toBe('high')
    chat.takeOver('/')
    expect(chat.currentEffort()).toBeUndefined()
    expect(chat.currentEffort({ level: 'low', at: Date.now() })).toBe('low')
    chat.takeOver('\x1bp')
    expect(chat.currentEffort()).toBeUndefined()
  })
})

describe('经 /tasks 面板停止后台任务', () => {
  const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
  const idle: TermAgentStatus = { source: 'hook', state: 'idle' }
  function panel(stopTask = true) {
    const chat = new ClaudeTerminalChat(undefined, false, false, false, false, false, false, undefined, stopTask)
    chat.hook({ name: 'SessionStart', sessionId })
    const written: string[] = []
    const send = (action: TerminalChatInputParams['action'], patch: Partial<TerminalChatInputParams> = {}, seq = 5, status = idle) =>
      chat.input(parseChatInput({ termId: 'term-1', sessionId, action, sendId: 'owner', revision: chat.revision, ...patch }),
        status, (bytes) => written.push(bytes.toString()), seq)
    return { chat, send, written }
  }
  const open = (stopTask?: boolean) => {
    const view = panel(stopTask)
    view.send('command', { text: '/tasks' })
    view.send('submit')
    view.written.length = 0
    return view
  }

  it('旧版 CLI、未核对画面和附带正文都不能进入面板', () => {
    expect(() => open(false)).toThrow()
    const { send, written } = open()
    // 回车刚写出，面板边框还没出现。
    expect(() => send('taskStop', { screenSeq: 5 })).toThrow()
    expect(() => send('taskStop')).toThrow()
    expect(() => send('taskStop', { screenSeq: 5, text: 'x' })).toThrow()
    expect(written).toEqual([])
    expect(() => panel().send('taskStop', { screenSeq: 5 })).toThrow()
  })

  it('只有发起方能按最新画面操作，边框分块输出也能识别，最多停止一次', () => {
    const { chat, send, written } = open()
    chat.output('▔▔▔▔▔')
    chat.output('▔▔▔▔▔\r\n  Background')
    expect(() => send('taskDown', { screenSeq: 4 })).toThrow()
    expect(() => send('taskDown', { screenSeq: 5, sendId: 'other' })).toThrow()
    expect(() => send('taskDown', { screenSeq: 5 }, 5, { source: 'hook', state: 'working' })).toThrow()
    send('taskDown', { screenSeq: 5 })
    send('taskOpen', { screenSeq: 5 })
    send('taskStop', { screenSeq: 5 })
    expect(() => send('taskStop', { screenSeq: 5 })).toThrow()
    expect(() => send('taskOpen', { screenSeq: 5 })).toThrow()
    send('taskClose')
    expect(written).toEqual(['\x1b[B', '\r', 'x', '\x1b'])
  })

  it('用户在终端接管或超时后不再接受按键', () => {
    vi.useFakeTimers()
    const taken = open()
    taken.chat.output('▔'.repeat(20))
    taken.chat.takeOver()
    expect(() => taken.send('taskStop', { screenSeq: 5 })).toThrow()
    const late = open()
    late.chat.output('▔'.repeat(20))
    vi.advanceTimersByTime(30_000)
    expect(() => late.send('taskStop', { screenSeq: 5 })).toThrow()
    expect([...taken.written, ...late.written]).toEqual([])
  })
})

describe('经回退菜单退回到用户编辑的消息之前', () => {
  const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
  const idle: TermAgentStatus = { source: 'hook', state: 'idle' }
  function open(rewindTo = true) {
    const chat = new ClaudeTerminalChat(undefined, false, false, false, false, false, false, undefined, false, rewindTo)
    chat.hook({ name: 'SessionStart', sessionId })
    const written: string[] = []
    const send = (action: TerminalChatInputParams['action'], patch: Partial<TerminalChatInputParams> = { screenSeq: 5 }, seq = 5) =>
      chat.input(parseChatInput({ termId: 'term-1', sessionId, action, sendId: 'owner', revision: chat.revision, ...patch }),
        idle, (bytes) => written.push(bytes.toString()), seq)
    send('command', { text: '/rewind' })
    send('submit', {})
    chat.output('▔'.repeat(20))
    written.length = 0
    return { chat, send, written }
  }

  it('打开范围和恢复各只许一次，恢复后只能清除退回的原文', () => {
    const { send, written } = open()
    expect(() => send('rewindUp', {})).toThrow()
    expect(() => send('rewindUp', { screenSeq: 4 })).toThrow()
    for (const action of ['rewindDown', 'rewindRestore', 'rewindClear', 'taskStop'] as const) expect(() => send(action)).toThrow()
    send('rewindUp')
    send('rewindOpen')
    // 第二次回车会直接确认默认范围，可能恢复代码。
    expect(() => send('rewindOpen')).toThrow()
    expect(() => send('rewindUp')).toThrow()
    send('rewindDown')
    send('rewindRestore')
    for (const action of ['rewindRestore', 'rewindClose', 'rewindDown'] as const) expect(() => send(action)).toThrow()
    send('rewindClear')
    expect(() => send('rewindClear')).toThrow()
    expect(written).toEqual(['\x1b[A', '\r', '\x1b[B', '\r', '\x03'])
  })

  it('收起后不再接受其他按键；接管、其他发起方和旧版 CLI 都不能操作', () => {
    const closing = open()
    closing.send('rewindOpen')
    closing.send('rewindClose', {})
    closing.send('rewindClose', {})
    expect(() => closing.send('rewindRestore')).toThrow()
    expect(closing.written).toEqual(['\r', '\x1b', '\x1b'])
    const taken = open()
    expect(() => taken.send('rewindUp', { screenSeq: 5, sendId: 'other' })).toThrow()
    taken.chat.takeOver()
    expect(() => taken.send('rewindUp')).toThrow()
    const old = open(false)
    expect(() => old.send('rewindUp')).toThrow()
    expect([...taken.written, ...old.written]).toEqual([])
  })
})
