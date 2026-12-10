import { describe, expect, it } from 'vitest'
import { AgentStatusInference, classifyAgentTitle, createTitleScanner, detectClaudeDialog, visibleText } from './agentInference'

const title = (text: string) => `\x1b]0;${text}\x07`

describe('标题标记', () => {
  it('Claude 的转圈与 ✳ 分别对应工作与空闲，其他标题不参与', () => {
    expect(classifyAgentTitle('claude', '◐ Fix bug')).toBe('working')
    expect(classifyAgentTitle('claude', '⠂ Fix bug')).toBe('working')
    expect(classifyAgentTitle('claude', '✳ Fix bug')).toBe('idle')
    expect(classifyAgentTitle('claude', 'Windows PowerShell')).toBeNull()
    // 其他 Agent 只认转圈
    expect(classifyAgentTitle('codex', '✳ x')).toBeNull()
    expect(classifyAgentTitle('codex', '⠋ repo')).toBe('working')
  })

  it('跨分块提取 OSC 0/2 标题，忽略其他 OSC', () => {
    const scan = createTitleScanner()
    expect(scan('a\x1b]0;◐ wo')).toEqual([])
    expect(scan('rk\x1b\\b\x1b]8;;http://x\x07\x1b]2;✳ done\x07')).toEqual(['◐ work', '✳ done'])
  })
})

describe('对话框识别', () => {
  it('去掉控制序列后识别审批与提问', () => {
    const screen = visibleText('\x1b[2KDo\x1b[1Cyou want to proceed?\r\n\x1b[36m❯ 1. Yes\x1b[0m\r\n  2. No')
    expect(screen).toContain('Do you want to proceed?')
    expect(detectClaudeDialog(screen)).toBe('permission')
    expect(detectClaudeDialog('Which one?\n❯ 1. A\n  2. B\nEnter to select')).toBe('question')
    expect(detectClaudeDialog('Do you want to proceed with the refactor? I can start now.')).toBeNull()
  })
})

describe('推断状态', () => {
  it('提交后经历工作再转空闲才算完成，下一次输入清除完成', () => {
    const inf = new AgentStatusInference()
    inf.output('claude', title('✳ Claude Code'), false)
    expect(inf.resolve('claude', false)).toEqual({ state: 'idle' })
    inf.input('hi\r')
    inf.output('claude', title('◐ hi'), true)
    expect(inf.resolve('claude', true)).toEqual({ state: 'working' })
    inf.output('claude', title('✳ hi'), true)
    // 标题优先于输出节奏
    expect(inf.resolve('claude', true)).toEqual({ state: 'done' })
    expect(inf.resolve('claude', false)).toEqual({ state: 'done' })
    inf.input('n')
    expect(inf.resolve('claude', false)).toEqual({ state: 'idle' })
  })

  it('未提交过输入时，启动重绘不算完成', () => {
    const inf = new AgentStatusInference()
    expect(inf.resolve('codex', true)).toEqual({ state: 'working' })
    expect(inf.resolve('codex', false)).toEqual({ state: 'idle' })
  })

  it('运行途中弹出的对话框显示为等待审批，回答后清除', () => {
    const inf = new AgentStatusInference()
    inf.input('run tests\r')
    inf.output('claude', title('◐ run'), true)
    inf.resolve('claude', true)
    inf.output('claude', `${title('✳ run')}Bash command\r\nDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No`, true)
    expect(inf.resolve('claude', true)).toEqual({ state: 'blocked', kind: 'permission' })
    inf.input('\r')
    expect(inf.resolve('claude', false)).toEqual({ state: 'idle' })
  })

  it('用户自己打开的选择菜单不算等待', () => {
    const inf = new AgentStatusInference()
    inf.output('claude', title('✳ Claude Code'), false)
    inf.input('/model\r')
    inf.output('claude', 'Select model\r\n❯ 1. Default\r\nEnter to select · Esc to cancel', false)
    expect(inf.resolve('claude', false)).toEqual({ state: 'idle' })
  })
})

describe('对话框先于标题画出', () => {
  it('标题转为空闲前的最后一块输出参与识别，不必等下一次重绘', () => {
    const inf = new AgentStatusInference()
    inf.input('pick\r')
    inf.output('claude', title('◐ pick'), true)
    inf.resolve('claude', true)
    // 对话框与标题分在两块到达：先画对话框，标题随后才转为 ✳
    inf.output('claude', 'Which one?\r\n❯ 1. A\r\n  2. B\r\nEnter to select · Esc to cancel', true)
    inf.output('claude', title('✳ pick'), false)
    expect(inf.resolve('claude', false)).toEqual({ state: 'blocked', kind: 'question' })
  })

  it('终端自动应答不清除完成', () => {
    const inf = new AgentStatusInference()
    inf.input('hi\r')
    inf.output('claude', title('◐ hi'), true)
    inf.resolve('claude', true)
    inf.output('claude', title('✳ hi'), false)
    expect(inf.resolve('claude', false)).toEqual({ state: 'done' })
    inf.input('\x1b[I')
    inf.input('\x1b[5;1R')
    expect(inf.resolve('claude', false)).toEqual({ state: 'done' })
  })
})
