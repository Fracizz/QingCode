import { describe, expect, it } from 'vitest'
import type { TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import { itemViewFromRaw } from './conversationItems'
import { appendImageNote } from './attachmentText'
import { terminalActiveTurn, terminalChatTimeline } from './terminalChat'
import { terminalTranscriptItems } from './terminalTranscript'

describe('Claude 终端聊天条目', () => {
  it('keeps send mode metadata with text and image messages', () => {
    expect(terminalTranscriptItems([
      { kind: 'user', id: 'a', text: 'ordinary' },
      { kind: 'user', id: 'b', text: 'more', imageCount: 1, images: ['b.png'], steering: 'currentTurn' },
      { kind: 'user', id: 'c', text: 'replace', sendMode: 'insert' },
      { kind: 'user', id: 'd', text: 'next', sendMode: 'steer' },
    ])).toMatchObject([{ id: 'a' }, { id: 'b', steering: 'currentTurn' }, { id: 'c', sendMode: 'insert' }, { id: 'd', steering: 'nextTurn' }])
  })

  it('翻页补齐提问时间后显示本轮耗时，忽略缺失或倒序时间及中间回复', () => {
    const user = { kind: 'user', id: 'user', text: '看看', sentAt: 1000 } as const
    const thinking = { kind: 'thinking', id: 'think', text: '先看看' } as const
    const reply = { kind: 'assistant', id: 'reply', text: '完成', completedAtMs: 108_000 } as const
    const tool = { kind: 'tool', id: 'tool', toolId: 'cmd', name: 'Bash', command: 'pwd' } as const
    const work = (entries: TerminalTranscriptEntry[]) =>
      terminalChatTimeline(terminalTranscriptItems(entries), false).find((entry) => entry.kind === 'work')
    expect(work([thinking, reply])?.durationMs).toBeNull()
    expect(work([user, thinking, reply])?.durationMs).toBe(107_000)
    expect(work([user, thinking, { ...reply, completedAtMs: undefined }])?.durationMs).toBeNull()
    expect(work([user, thinking, { ...reply, completedAtMs: 0 }])?.durationMs).toBeNull()
    expect(work([user, thinking, reply, tool])?.durationMs).toBeNull()
  })

  it('一轮被压缩、切换模型、引导或答题切开时，整轮耗时只显示在最后一个工作摘要上', () => {
    const user = { kind: 'user', id: 'user', text: '看看', sentAt: 1000 } as const
    const tool = (id: string) => ({ kind: 'tool', id, toolId: id, name: 'Bash', command: 'pwd' }) as const
    const reply = (id: string, completedAtMs: number) => ({ kind: 'assistant', id, text: id, completedAtMs }) as const
    const durations = (entries: TerminalTranscriptEntry[], active = false) =>
      terminalChatTimeline(terminalTranscriptItems(entries), active).flatMap((entry) => entry.kind === 'work' ? [entry.durationMs] : [])
    const compaction = { kind: 'compaction', id: 'compact' } as const
    const splits: TerminalTranscriptEntry[][] = [
      [compaction],
      [{ kind: 'modelSwitch', id: 'model', model: 'Sonnet 5.5' }],
      [{ kind: 'user', id: 'steer', text: '补充', steering: 'currentTurn', sentAt: 50_000 }],
      [{ kind: 'tool', id: 'ask', toolId: 'ask', name: 'AskUserQuestion' },
        { kind: 'toolResult', id: 'answer', toolId: 'ask', text: '', answers: [{ question: '颜色？', answer: '绿色' }] }],
    ]
    for (const split of splits) {
      expect(durations([user, tool('a'), ...split, tool('b'), reply('完成', 108_000)])).toEqual([null, 107_000])
      // 压缩前的中间说明不能当作整轮结束，后续只有正文时耗时留在唯一的摘要上。
      expect(durations([user, tool('a'), reply('中间', 40_000), ...split, tool('b'), reply('完成', 108_000)])).toEqual([null, 107_000])
      expect(durations([user, tool('a'), ...split, reply('完成', 108_000)])).toEqual([107_000])
    }
    const next = { ...user, id: 'next', sentAt: 200_000 }
    expect(durations([user, tool('a'), reply('完成', 11_000), compaction, next, tool('b'), reply('下一轮', 203_000)])).toEqual([10_000, 3000])
    expect(durations([user, tool('a'), reply('中间', 40_000), compaction, tool('b')], true)).toEqual([null])
    expect(durations([tool('a'), compaction, tool('b'), reply('完成', 108_000)])).toEqual([null, null])
    expect(durations([user, tool('a'), { kind: 'interruption', id: 'stop' }, tool('b'), reply('完成', 108_000)])).toEqual([null, null])
  })

  it('去掉 CLI 在粘贴正文前后补的空行，保留首行缩进和正文空行，开头的引用可识别', () => {
    const text = (value: string) => terminalTranscriptItems([{ kind: 'user', id: 'u', text: value }])[0]
    expect(text('\n\n> 引用\n评论\n\n正文\n')).toMatchObject({ text: '> 引用\n评论\n\n正文' })
    expect(text('\n  缩进')).toMatchObject({ text: '  缩进' })
  })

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

  it('CLI 停下或开始新一轮后，没有结果的工具按中断显示', () => {
    const call: TerminalTranscriptEntry = { id: 'shell', kind: 'tool', toolId: 'sh', name: 'Bash', command: 'pytest' }
    const next: TerminalTranscriptEntry = { id: 'next', kind: 'user', text: '继续' }
    const status = (entries: TerminalTranscriptEntry[], stopped = false) =>
      terminalTranscriptItems(entries, [], [], stopped).find((item) => item.kind === 'command')?.status
    expect(status([call])).toBe('inProgress')
    expect(status([call], true)).toBe('interrupted')
    expect(status([call, next])).toBe('interrupted')
    expect(status([call, { ...next, steering: 'currentTurn' }])).toBe('inProgress')
    expect(status([call, next, { id: 'r', kind: 'toolResult', toolId: 'sh', text: 'ok' }], true)).toBe('completed')
  })

  it('命令和其他工具带起止时间，等待用户的工具与旧数据不带', () => {
    const timing = (name: string, at?: number, resultAt?: number, command?: string) => {
      const item = terminalTranscriptItems([
        { id: 'tool', kind: 'tool', toolId: 't', name, ...(command ? { command } : {}), ...(at === undefined ? {} : { at }) },
        { id: 'result', kind: 'toolResult', toolId: 't', text: 'ok', ...(resultAt === undefined ? {} : { at: resultAt }) },
      ])[0]!
      return Object.fromEntries(Object.entries(item).filter(([key]) => key.endsWith('AtMs') || key === 'includesApproval'))
    }
    expect(timing('Bash', 1000, 3000, 'ls')).toEqual({ startedAtMs: 1000, completedAtMs: 3000, includesApproval: true })
    expect(timing('Read', 1000, 3000)).toEqual({ startedAtMs: 1000, completedAtMs: 3000, includesApproval: true })
    expect(timing('Read', 1000)).toEqual({ startedAtMs: 1000 })
    for (const name of ['ExitPlanMode', 'AskUserQuestion']) expect(timing(name, 1000, 3000)).toEqual({})
    for (const command of ['ls', undefined]) expect(timing('Bash', undefined, undefined, command)).toEqual({})
    expect(terminalTranscriptItems([{ id: 'tool', kind: 'tool', toolId: 't', name: 'Read', at: 1000 }])[0])
      .not.toHaveProperty('completedAtMs')
  })

  it('转入后台的命令带标记，其他命令不带', () => {
    const items = terminalTranscriptItems([
      { id: 'a', kind: 'tool', toolId: 'a', name: 'Bash', command: 'pnpm dev' }, { id: 'b', kind: 'tool', toolId: 'b', name: 'Bash', command: 'ls' },
      { id: 'ar', kind: 'toolResult', toolId: 'a', text: '', backgroundTask: { id: 'task' } }, { id: 'br', kind: 'toolResult', toolId: 'b', text: '' },
    ])
    expect(items[0]).toMatchObject({ kind: 'command', background: true })
    expect(items[1]).not.toHaveProperty('background')
  })

  it('本轮从最近一次提问开始，引导和回答不算，提问未加载时没有开始时间', () => {
    const rest: Parameters<typeof terminalActiveTurn>[0] = [
      { kind: 'reasoning', id: 'r', summary: '', streaming: false }, { kind: 'user', id: 'steer', text: '', steering: 'currentTurn', sentAt: 2000 },
      { kind: 'user', id: 'answer', text: '', answeredQuestions: [{ questionItemId: 'q', question: 'q', answer: 'a' }] },
    ]
    const itemIds = ['r', 'steer', 'answer']
    expect(terminalActiveTurn([{ kind: 'user', id: 'old', text: '' }, { kind: 'user', id: 'u', text: '', sentAt: 1000 }, ...rest]))
      .toEqual({ startMs: 1000, itemIds })
    expect(terminalActiveTurn(rest)).toEqual({ itemIds })
    expect(terminalActiveTurn([])).toEqual({ itemIds: [] })
  })

  it('优先展示原始补丁，并保留工具失败结果、压缩和中断的时序', () => {
    const entries: TerminalTranscriptEntry[] = [
      { id: 'file', kind: 'tool', toolId: 'edit', name: 'Edit', change: { path: 'before', kind: 'update', diff: 'preview' } },
      { id: 'generic', kind: 'tool', toolId: 'generic', name: 'Read' },
      { id: 'result', kind: 'toolResult', toolId: 'edit', text: 'done',
        change: { path: 'after', kind: 'update', diff: 'real', authoritativeDiff: true } },
      { id: 'generic-result', kind: 'toolResult', toolId: 'generic', text: 'file missing', failed: true },
      { id: 'compact', kind: 'compaction', tokens: { before: 381_518, after: 33_676 } },
      { id: 'pending', kind: 'tool', toolId: 'pending', name: 'Bash', command: 'sleep 2' },
      { id: 'marker', kind: 'interruption' },
    ]
    expect(terminalTranscriptItems(entries)).toMatchObject([
      { kind: 'fileChange', id: 'file', status: 'completed',
        changes: [{ path: 'after', kind: 'update', diff: 'real', authoritativeDiff: true }] },
      { kind: 'other', id: 'generic', status: 'failed', toolDetails: { name: 'Read', result: 'file missing' } },
      { kind: 'other', id: 'compact', type: 'contextCompaction', status: 'completed', compaction: { before: 381_518, after: 33_676 } },
      { kind: 'command', id: 'pending', status: 'interrupted' },
      { kind: 'notice', id: 'marker', text: '本轮已中断', persistent: true },
    ])
  })
})

it('翻页回顾只出现一次，后续自动唤醒不继承旧耗时', () => {
  const recap = { id: 'summary', kind: 'recap', text: '进度' } as const
  const items = terminalTranscriptItems([
    { kind: 'user', id: 'user', text: '问题', sentAt: 1000 },
    { kind: 'thinking', id: 'think', text: '先看看' },
    { kind: 'assistant', id: 'reply', text: '完成', completedAtMs: 2000 },
    recap, recap, { kind: 'thinking', id: 'wake', text: '继续' },
    { kind: 'assistant', id: 'second', text: '完成', completedAtMs: 9000 },
  ])
  expect(items.filter((item) => item.kind === 'notice')).toMatchObject([{ text: '回顾：进度' }])
  expect(terminalActiveTurn(items)).toEqual({ itemIds: ['wake', 'second'] })
  expect(terminalChatTimeline(items, false).filter((item) => item.kind === 'work').map((item) => item.durationMs)).toEqual([1000, null])
})
