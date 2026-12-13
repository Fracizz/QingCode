import { describe, expect, it } from 'vitest'
import type { TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import { itemViewFromRaw } from './conversationItems'
import { appendImageNote } from './attachmentText'
import { terminalTranscriptItems, terminalTranscriptPlan } from './terminalTranscript'
import { terminalPanelOptions } from './terminalLive'

describe('Claude 终端聊天条目', () => {
  it('AskUserQuestion 成功回执复用普通问答卡片，失败、中断和其他工具保留工具状态', () => {
    const tool = { id: 'q', kind: 'tool', toolId: 'call1', name: 'AskUserQuestion' } as const
    const result: TerminalTranscriptEntry = {
      id: 'r', kind: 'toolResult', toolId: 'call1', text: '内部格式', answers: [{ question: '颜色？', answer: '绿色' }],
    }
    expect(terminalTranscriptItems([tool, result, result])).toEqual([{
      id: 'q', kind: 'user', text: '颜色？\n绿色',
      answeredQuestions: [{ questionItemId: 'call1:0', question: '颜色？', answer: '绿色' }],
    }])
    expect(terminalTranscriptItems([tool, { ...result, failed: true }])[0]).toMatchObject({ kind: 'other', status: 'failed' })
    expect(terminalTranscriptItems([tool, { ...result, interrupted: true }])[0]).toMatchObject({ kind: 'other', status: 'interrupted' })
    expect(terminalTranscriptItems([{ ...tool, name: 'Read' }, result])[0]?.kind).toBe('other')
  })

  it('终端与结构化回复保留真实模型，未知来源不猜测', () => {
    const items = terminalTranscriptItems([
      { kind: 'assistant', id: 'a', text: '一', model: 'model-1' },
      { kind: 'assistant', id: 'b', text: '二' },
      { kind: 'assistant', id: 'c', text: '三', model: 'gateway/model-2' },
    ])
    expect(items[0]).toMatchObject({ model: 'model-1' })
    expect(items[1]).not.toHaveProperty('model')
    expect(items[2]).toMatchObject({ model: 'gateway/model-2' })
    const item = { type: 'agentMessage', id: 'assistant', text: '答复' }
    expect(itemViewFromRaw({ ...item, model: 'actual' }, 0, false)).toMatchObject({ model: 'actual' })
    expect(itemViewFromRaw({ ...item, model: '<synthetic>' }, 0, false)).not.toHaveProperty('model')
  })
  it('按回执顺序在对话中显示切换提示，重叠页不重复显示', () => {
    const effort = { id: 'e', kind: 'effortSwitch', effort: 'high' } as const
    expect(terminalTranscriptItems([
      { id: 'a', kind: 'assistant', text: '完成', model: 'old' },
      { id: 'm', kind: 'modelSwitch', model: 'Sonnet 5.5' }, effort, effort,
      { id: 'b', kind: 'user', text: '继续' },
    ])).toMatchObject([
      { kind: 'agent' },
      { kind: 'notice', text: '模型已切换为 Sonnet 5.5' },
      { kind: 'notice', text: '思考强度已切换为高' },
      { kind: 'user' },
    ])
  })

  it('图片消息隐藏注入编号，普通消息保留同名文字', () => {
    const text = appendImageNote('[Image #1]\n\n[QA.png] 检查', ['QA.png'])
    expect(terminalTranscriptItems([
      { kind: 'user', id: 'a', text, imageCount: 1 },
      { kind: 'user', id: 'b', text },
    ])).toMatchObject([{ text: '[QA.png] 检查\n\n图片附件（1）' }, { text }])
  })

  it('图文保留普通聊天需要的文件名说明，纯图片不追加计数，重叠页不重复展示', () => {
    const text = appendImageNote('[a.png] [b.png] 看看', ['a.png', 'b.png'])
    const images = ['data:image/png;base64,YQ==', 'data:image/png;base64,Yg==']
    const row = { kind: 'user', id: 'u', text: '[Image #3] [Image #4]\n' + text, imageCount: 2, images } as const
    expect(terminalTranscriptItems([row, row, { ...row, id: 'only', text: '' }])).toEqual([
      { kind: 'user', id: 'u', text, images }, { kind: 'user', id: 'only', text: '', images },
    ])
  })

  it('拼接重叠页后按内容块和工具 ID 去重，并把晚到的结果更新到原位置', () => {
    const user: TerminalTranscriptEntry = { id: 'user', kind: 'user', text: '看看', imageCount: 2, sentAt: 123 }
    const thought: TerminalTranscriptEntry = { id: 'think', kind: 'thinking', messageId: 'm', text: '先看看' }
    const text: TerminalTranscriptEntry = { id: 'text', kind: 'assistant', messageId: 'm', text: '第一段' }
    const call: TerminalTranscriptEntry = { id: 'shell', kind: 'tool', toolId: 'sh', name: 'Bash', command: 'echo a', cwd: '/work' }
    const result: TerminalTranscriptEntry = { id: 'result', kind: 'toolResult', toolId: 'sh', text: 'a', exitCode: 0 }
    const older = [user, thought, text, call]
    const recent: TerminalTranscriptEntry[] = [
      call, { ...text, id: 'replayed' }, { ...call, id: 'repeated-call' },
      { ...text, id: 'continuation', text: '第二段' }, result, result,
      { ...result, id: 'orphan', toolId: 'missing' },
      { ...text, id: 'independent', messageId: 'm2' },
      { ...user, id: 'another-user', text: '', imageCount: 1 },
    ]
    expect(terminalTranscriptItems(older).at(-1)).toMatchObject({ kind: 'command', status: 'inProgress' })
    expect(terminalTranscriptItems([...older, ...recent])).toMatchObject([
      { kind: 'user', id: 'user', text: '看看\n\n图片附件（2）', sentAt: 123 },
      { kind: 'reasoning', id: 'think', summary: '先看看', streaming: false },
      { kind: 'agent', id: 'text', text: '第一段', streaming: false },
      { kind: 'command', id: 'shell', command: 'echo a', cwd: '/work', output: 'a', exitCode: 0, status: 'completed' },
      { kind: 'agent', id: 'continuation', text: '第二段' },
      { kind: 'agent', id: 'independent', text: '第一段' },
      { kind: 'user', id: 'another-user', text: '图片附件（1）' },
    ])
  })

  it('优先展示原始补丁，并保留工具失败结果、压缩和中断的时序', () => {
    const entries: TerminalTranscriptEntry[] = [
      { id: 'file', kind: 'tool', toolId: 'edit', name: 'Edit', change: { path: 'before', kind: 'update', diff: 'preview' } },
      { id: 'generic', kind: 'tool', toolId: 'generic', name: 'Read' },
      { id: 'result', kind: 'toolResult', toolId: 'edit', text: 'done',
        change: { path: 'after', kind: 'update', diff: 'real', authoritativeDiff: true } },
      { id: 'generic-result', kind: 'toolResult', toolId: 'generic', text: 'file missing', failed: true },
      { id: 'compact', kind: 'compaction' },
      { id: 'pending', kind: 'tool', toolId: 'pending', name: 'Bash', command: 'sleep 2' },
      { id: 'marker', kind: 'interruption' },
    ]
    expect(terminalTranscriptItems(entries)).toMatchObject([
      { kind: 'fileChange', id: 'file', status: 'completed',
        changes: [{ path: 'after', kind: 'update', diff: 'real', authoritativeDiff: true }] },
      { kind: 'other', id: 'generic', status: 'failed', toolDetails: { name: 'Read', result: 'file missing' } },
      { kind: 'other', id: 'compact', type: 'contextCompaction', status: 'completed' },
      { kind: 'command', id: 'pending', status: 'interrupted' },
      { kind: 'notice', id: 'marker', text: '本轮已中断', persistent: true },
    ])
  })

  it('API 错误显示为错误提示并结束未完成的工具，任务清单取最近一次成功的 TodoWrite', () => {
    const entries: TerminalTranscriptEntry[] = [
      { id: 'a', kind: 'tool', toolId: 't1', name: 'TodoWrite', todos: [{ step: '一', status: 'completed' }] },
      { id: 'a-r', kind: 'toolResult', toolId: 't1', text: 'ok' },
      { id: 'b', kind: 'tool', toolId: 't2', name: 'TodoWrite', todos: [{ step: '二', status: 'pending' }] },
      { id: 'b-r', kind: 'toolResult', toolId: 't2', text: 'bad', failed: true },
      { id: 'run', kind: 'tool', toolId: 't3', name: 'Bash', command: 'ls' },
      { id: 'err', kind: 'apiError', text: 'API Error: 500' },
    ]
    expect(terminalTranscriptPlan(entries)).toEqual({ turnId: 't1', explanation: null, steps: [{ step: '一', status: 'completed' }] })
    expect(terminalTranscriptItems(entries).slice(-2)).toMatchObject([
      { kind: 'command', id: 'run', status: 'failed' },
      { kind: 'notice', id: 'err', text: 'API Error: 500', tone: 'error' },
    ])
  })

  it('审批和单选提问面板解析连续编号选项，多选和非面板列表不提供点选', () => {
    const permission = { kind: 'permission' as const, text: 'Bash command\nnpm test\nDo you want to proceed?\n❯ 1. Yes\n2. Yes, and don\'t ask again\n3. No, and tell Claude what to do differently (esc)' }
    expect(terminalPanelOptions(permission)).toEqual([
      { index: 1, label: 'Yes', selected: true },
      { index: 2, label: "Yes, and don't ask again", selected: false },
      { index: 3, label: 'No, and tell Claude what to do differently (esc)', selected: false },
    ])
    expect(terminalPanelOptions({ kind: 'question', text: '颜色？\n❯ 1. [ ] 红\n2. [ ] 绿\nEnter to submit' })).toEqual([])
    expect(terminalPanelOptions({ kind: 'question', text: '颜色？\n❯ 1. 红\n3. 绿' })).toEqual([])
    expect(terminalPanelOptions({ kind: 'usage', text: '1. a\n2. b' })).toEqual([])
  })
})
