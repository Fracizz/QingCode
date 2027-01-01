import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { MapContext, V2Notification } from '../agentV2'
import {
  addUsage,
  contentText,
  emptyMapState,
  finishTurnNotifications,
  mapPiEvent,
  piFileChanges,
  piTokenUsage,
  piToolItem,
  type MapState,
} from './items'
import { messagesToThread, piThread } from './history'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixture = path.join(here, 'fixtures', 'real-prompt.jsonl')
const ctx: MapContext = { threadId: 'thread-1', turnId: 'turn-1', cwd: '/work' }

function realEvents(): unknown[] {
  return fs
    .readFileSync(fixture, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown)
}

function replay(events: unknown[], state0 = emptyMapState()): {
  notes: V2Notification[]
  state: MapState
  turnEnd?: { status: string; error: string | null }
} {
  let state = state0
  const notes: V2Notification[] = []
  let turnEnd: { status: string; error: string | null } | undefined
  for (const event of events) {
    const mapped = mapPiEvent(event, ctx, state)
    state = mapped.state
    notes.push(...mapped.notifications)
    if (mapped.turnEnd) turnEnd = mapped.turnEnd
  }
  return { notes, state, turnEnd }
}

it('回复只显示每条 assistant 消息上报的模型，切换后不改写之前的回复', () => {
  const message = (model: string) => ({ role: 'assistant', model, content: [{ type: 'text', text: '回复' }] })
  const { notes } = replay(['first', 'second'].flatMap((model) => [
    { type: 'message_start', message: message(model) }, { type: 'message_end', message: message(model) },
  ]))
  expect(notes.filter((n) => n.method === 'item/completed').map((n) => n.params.item))
    .toMatchObject([{ model: 'first' }, { model: 'second' }])
})

it('shell 快照追加、替换和结算时保留真实退出码', () => {
  const tool = { toolCallId: 'shell', toolName: 'bash' }
  const content = (text: string) => [{ type: 'text', text }]
  const partial = (text: string) => ({ ...tool, type: 'tool_execution_update', partialResult: { content: content(text) } })
  const { notes } = replay([
    { ...tool, type: 'tool_execution_start', args: { command: 'exit 17' } },
    partial('first\n'), partial('first\nsecond'), partial('second'),
    { ...tool, type: 'tool_execution_end', result: { content: content('Command exited with code 17'),
      structuredContent: { exit_code: 17 } }, isError: true },
  ])
  expect(notes.filter((note) => note.method === 'item/commandExecution/outputDelta').map((note) => note.params.delta))
    .toEqual(['first\n', 'second'])
  expect(notes.at(-2)?.params.item).toMatchObject({ aggregatedOutput: 'second', status: 'inProgress' })
  expect(notes.at(-1)?.params.item).toMatchObject({ exitCode: 17, status: 'failed' })
})

it('重开历史保留通用工具输出、真实补丁、退出码及显式可见的扩展消息', () => {
  const patch = '--- a/main.ts\n+++ b/main.ts\n@@ -42,1 +42,1 @@\n-a\n+b'
  const content = (text: string) => [{ type: 'text', text }]
  const call = (id: string, name: string, args: object) => ({ type: 'toolCall', id, name, arguments: args })
  const custom = { role: 'custom', content: '扩展提示', display: true, timestamp: 5 }
  const { items } = messagesToThread({ id: 's1', cwd: '/work' }, [
    { role: 'user', content: '检查' },
    { role: 'assistant', content: [
      call('r', 'read', { path: 'main.ts' }),
      call('e', 'edit', { path: 'main.ts', edits: [{ oldText: 'a', newText: 'b' }] }),
      call('c', 'bash', { command: 'exit 17' }),
    ] },
    { role: 'toolResult', toolCallId: 'r', content: content('文件内容') },
    { role: 'toolResult', toolCallId: 'e', details: { patch } },
    { role: 'toolResult', toolCallId: 'c', content: content('Command exited with code 17'), isError: true },
    custom, { ...custom, content: '隐藏上下文', display: false },
  ])
  expect(items.slice(1)).toMatchObject([
    { type: 'dynamicToolCall', contentItems: content('文件内容'), success: true },
    { type: 'fileChange', changes: [{ diff: patch, authoritativeDiff: true }] },
    { type: 'commandExecution', exitCode: 17, status: 'failed' },
    { type: 'piCustomMessage', text: '扩展提示' },
  ])
})

it('历史里的扩展工具图片随结果下发，读取图片文件只留路径', () => {
  const image = { type: 'image', data: 'AA==', mimeType: 'image/png' }
  const call = (id: string, name: string, args: object) => ({ type: 'toolCall', id, name, arguments: args })
  const { items } = messagesToThread({ id: 's1', cwd: '/work' }, [
    { role: 'user', content: '检查' },
    { role: 'assistant', content: [call('r', 'read', { path: 'a.png' }), call('s', 'screenshot', {})] },
    { role: 'toolResult', toolCallId: 'r', content: [image] },
    { role: 'toolResult', toolCallId: 's', content: [image] },
  ])
  expect(items.slice(1).map((item) => item.contentItems)).toEqual([
    [{ type: 'text', text: '' }], [{ type: 'text', text: '' }, { type: 'inputImage', imageUrl: 'data:image/png;base64,AA==' }],
  ])
})

describe('真实 pi 录制事件回放 → v2 通知', () => {
  it('fixture 是真实录制的会话事件且不含凭据字段', () => {
    const events = realEvents()
    expect(events.length).toBeGreaterThan(40)
    expect(events.some((event) => (event as { type?: string }).type === 'agent_settled')).toBe(true)
    const text = fs.readFileSync(fixture, 'utf8')
    expect(text).not.toMatch(/(api[_-]?key|password|passphrase|Bearer |auth\.json|sk-[A-Za-z0-9]{8,})/i)
  })

  it('文本/思考增量、bash 命令项、tokenUsage、turn/completed 全部映射出来', () => {
    const { notes, turnEnd } = replay(realEvents())
    const methods = notes.map((note) => note.method)
    expect(methods).toContain('item/agentMessage/delta')
    expect(methods).toContain('item/reasoning/summaryTextDelta')
    expect(methods).toContain('item/commandExecution/outputDelta')
    expect(methods).toContain('item/started')
    expect(methods).toContain('item/completed')

    const commandStarted = notes.find(
      (note) =>
        note.method === 'item/started' &&
        (note.params.item as { type?: string })?.type === 'commandExecution',
    )
    expect((commandStarted?.params.item as { command?: string })?.command).toBe('ls -la')

    const commandCompleted = notes.find(
      (note) =>
        note.method === 'item/completed' &&
        (note.params.item as { type?: string })?.type === 'commandExecution',
    )
    const item = commandCompleted?.params.item as {
      status?: string
      aggregatedOutput?: string
      exitCode?: number | null
    }
    expect(item?.status).toBe('completed')
    expect(item?.aggregatedOutput).toContain('hello.txt')
    expect(item?.exitCode).toBe(0)

    const agentDelta = notes
      .filter((note) => note.method === 'item/agentMessage/delta')
      .map((note) => String(note.params.delta))
      .join('')
    expect(agentDelta).toContain('hello.txt')

    const completed = notes.filter((note) => note.method === 'turn/completed')
    expect(completed).toHaveLength(1)
    expect((completed[0]?.params.turn as { status?: string })?.status).toBe('completed')
    expect(turnEnd?.status).toBe('completed')

    const usage = notes.find((note) => note.method === 'thread/tokenUsage/updated')
    const tokenUsage = usage?.params.tokenUsage as { total?: { totalTokens?: number } }
    expect(tokenUsage?.total?.totalTokens).toBeGreaterThan(0)

    // pi 没有审批机制：绝不伪造 requestApproval。
    expect(methods.some((method) => method.includes('requestApproval'))).toBe(false)
  })
})

describe('turn 结束状态', () => {
  it('pi 自动重试成功后按本次成功结算，扩展错误和最终重试错误仍保留', () => {
    const failed = { type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: '529 overloaded' } }
    const success = { type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '已恢复' }] } }
    const settled = { type: 'agent_settled' }
    expect(replay([failed, { type: 'auto_retry_start' }, success, { type: 'auto_retry_end', success: true }, settled]).turnEnd)
      .toEqual({ status: 'completed', error: null })
    expect(replay([failed, { type: 'auto_retry_end', success: false, finalError: '连续失败' }, settled]).turnEnd)
      .toEqual({ status: 'failed', error: '连续失败' })
    expect(replay([{ type: 'extension_error', error: '扩展失败' }, success, settled]).turnEnd)
      .toEqual({ status: 'failed', error: '扩展失败' })
  })

  it('abort 后的 agent_settled 映射为 interrupted', () => {
    const { notes, turnEnd } = replay([
      { type: 'message_start', message: { role: 'assistant', content: [] } },
      { type: 'agent_settled', aborted: true },
    ])
    const completed = notes.find((note) => note.method === 'turn/completed')
    expect((completed?.params.turn as { status?: string })?.status).toBe('interrupted')
    expect(turnEnd?.status).toBe('interrupted')
  })

  it('provider 错误映射为 failed，并把原因写进 turn.error', () => {
    const { notes } = replay([
      {
        type: 'message_update',
        assistantMessageEvent: { type: 'error', reason: 'aborted', error: { errorMessage: '上游不可用' } },
      },
      { type: 'agent_settled', aborted: false },
    ])
    const completed = notes.find((note) => note.method === 'turn/completed')
    const turn = completed?.params.turn as { status?: string; error?: { message?: string } }
    expect(turn?.status).toBe('failed')
    expect(turn?.error?.message).toContain('上游不可用')
  })

  it('仍在 inProgress 的 item 在轮次结束时补 completed', () => {
    const state = emptyMapState()
    state.items.i1 = { type: 'commandExecution', id: 'i1', status: 'inProgress', exitCode: null }
    state.order.push('i1')
    const notes = finishTurnNotifications(ctx, state, 'failed', '出错了')
    const completed = notes.find(
      (note) => note.method === 'item/completed' && note.params.itemId === 'i1',
    )
    expect((completed?.params.item as { status?: string; exitCode?: number })?.status).toBe('failed')
    expect((completed?.params.item as { exitCode?: number })?.exitCode).toBe(1)
  })
})

describe('pi 工具 → v2 item', () => {
  it('bash/powershell → commandExecution，edit/write → fileChange（统一 diff），其它 → dynamicToolCall', () => {
    expect(piToolItem('i1', 'bash', { command: 'ls -la' }, '/work')).toMatchObject({
      type: 'commandExecution',
      command: 'ls -la',
      cwd: '/work',
    })
    expect(piToolItem('i2', 'powershell', { command: 'Get-ChildItem' }, 'C:/w').type).toBe(
      'commandExecution',
    )
    const write = piToolItem('i3', 'write', { path: 'a.ts', content: 'let a = 1\n' }, '/work')
    expect(write.type).toBe('fileChange')
    expect((write.changes as { diff: string }[])[0]?.diff).toContain('+let a = 1')
    expect(piToolItem('i4', 'read', { path: 'a.ts' }, '/work').type).toBe('dynamicToolCall')
  })

  it('edit 的 edits 数组逐项生成统一 diff', () => {
    const changes = piFileChanges('edit', {
      path: 'a.ts',
      edits: [
        { oldText: 'const a = 1', newText: 'const a = 2' },
        { oldText: 'foo()', newText: 'bar()' },
      ],
    })
    expect(changes).toHaveLength(1)
    expect(String((changes[0] as { diff: string }).diff)).toContain('-const a = 1')
    expect(String((changes[0] as { diff: string }).diff)).toContain('+bar()')
  })

  it('contentText 兼容字符串与文本块数组', () => {
    expect(contentText('hello')).toBe('hello')
    expect(contentText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }])).toBe('a\nb')
  })
})

describe('用量与历史', () => {
  it('usage 按 assistant 消息累加，reasoning 已包含在 output 里不重复计数', () => {
    const first = addUsage(null, {
      input: 10,
      output: 2,
      cacheRead: 3,
      cacheWrite: 0,
      totalTokens: 15,
      reasoning: 1,
      cost: { total: 0.01 },
    })
    const total = addUsage(first, {
      input: 20,
      output: 4,
      cacheRead: 5,
      cacheWrite: 0,
      totalTokens: 29,
      reasoning: 2,
      cost: { total: 0.02 },
    })
    const usage = piTokenUsage(total!)
    expect(usage.total).toMatchObject({ totalTokens: 44, outputTokens: 6 })
    expect((usage.total as { inputTokens: number }).inputTokens).toBe(38)
    expect(usage.estimatedCostUsd).toBeCloseTo(0.03)
  })

  it('get_messages 历史按用户消息切分 turns，并补全工具结果', () => {
    const history = messagesToThread(
      { id: 's1', cwd: '/work', preview: '列出当前目录' },
      [
        { role: 'system', content: '' },
        { role: 'user', content: [{ type: 'text', text: '列出当前目录' }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '要用 bash' },
            { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } },
            { type: 'text', text: '完成' },
          ],
          usage: { input: 1, output: 1, totalTokens: 2 },
          stopReason: 'toolUse',
        },
        {
          role: 'toolResult',
          toolCallId: 'c1',
          toolName: 'bash',
          content: [{ type: 'text', text: 'a.ts' }],
          isError: false,
        },
        { role: 'user', content: '谢谢' },
        { role: 'assistant', content: [{ type: 'text', text: '不客气' }], stopReason: 'stop' },
      ],
    )
    expect(history.turns).toHaveLength(2)
    const types = history.items.map((item) => item.type as string)
    expect(types).toContain('userMessage')
    expect(types).toContain('agentMessage')
    expect(types).toContain('reasoning')
    expect(types).toContain('commandExecution')
    const command = history.items.find((item) => item.type === 'commandExecution')
    expect(command).toMatchObject({ status: 'completed', aggregatedOutput: 'a.ts', exitCode: 0 })
    expect((history.thread.turns as unknown[])).toHaveLength(2)
    expect(history.thread).toMatchObject({ modelProvider: 'pi', cliVersion: 'pi-rpc' })
  })

  it('历史里出错的回复把 turn 标为 failed 并保留原因，重试成功后恢复', () => {
    const failed = { role: 'assistant', content: [], stopReason: 'error', errorMessage: '429: usage limit reached' }
    const history = messagesToThread({ id: 's1', cwd: '/work' }, [
      { role: 'user', content: '你好' },
      failed,
      failed,
      { role: 'user', content: '再试' },
      failed,
      { role: 'assistant', content: [{ type: 'text', text: '好了' }], stopReason: 'stop' },
    ])
    const turns = history.turns as { status: string; error: { message: string } | null }[]
    expect(turns[0]).toMatchObject({ status: 'failed', error: { message: '429: usage limit reached' } })
    expect(turns[1]).toMatchObject({ status: 'completed', error: null })
  })

  it('历史按引导实际送达的轮次切分', () => {
    const { turns } = messagesToThread({ id: 's1', cwd: '/work' }, [
      { role: 'user', content: '首轮', timestamp: 1 },
      { role: 'user', content: '补充到首轮', timestamp: 2 },
      { role: 'user', content: '下一轮的输入', timestamp: 3 },
    ], new Map([
      ['2', { id: 'current', clientId: null, steering: 'currentTurn' }],
      ['3', { id: 'next', clientId: null, steering: 'nextTurn' }],
    ]))
    expect(turns).toMatchObject([
      { id: 'turn-s1-0', items: [{ type: 'userMessage' }, { id: 'current' }] },
      { id: 'turn-s1-2', items: [{ id: 'next' }] },
    ])
  })

  it('历史里展开的技能和 @文件收回成标签', () => {
    const history = messagesToThread({ id: 's1', cwd: '/work' }, [
      { role: 'user', content: '<skill name="review" location="/s/SKILL.md">\nReferences are relative to /s.\n\n正文\n</skill>\n\n看看' },
      { role: 'user', content: [{ type: 'text', text: '<file name="/w/a.xml">\n<file>\n</file>\n</file>\n<file name="C:\\w\\b.png"></file>\n分析一下' }] },
      { role: 'user', content: '<file name="/w/c.md">\n内容\n</file>\n' },
      { role: 'user', content: '<file name="x"> 是什么标签？' },
    ])
    expect(history.items.map((item) => item.content)).toMatchObject([
      [{ type: 'text', text: '/skill:review 看看' }],
      [{ type: 'text', text: '分析一下' }, { type: 'mention', name: 'a.xml', path: '/w/a.xml' }, { type: 'mention', name: 'b.png' }],
      [{ type: 'mention', name: 'c.md' }],
      [{ type: 'text', text: '<file name="x"> 是什么标签？' }],
    ])
  })

  it('历史保留中断、压缩与直接执行的命令', () => {
    const history = messagesToThread({ id: 's1', cwd: '/work' }, [
      { role: 'compactionSummary', summary: '摘要', tokensBefore: 10 },
      { role: 'user', content: '开始' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'sleep 9' } }], stopReason: 'aborted', errorMessage: 'Request was aborted' },
      { role: 'bashExecution', command: 'ls', output: 'a.ts', exitCode: 0, cancelled: false },
      { role: 'user', content: '继续' },
      { role: 'assistant', content: [], stopReason: 'aborted' },
      { role: 'assistant', content: [{ type: 'text', text: '好了' }], stopReason: 'stop' },
    ])
    expect(history.turns).toMatchObject([
      { status: 'completed', items: [{ type: 'contextCompaction', status: 'completed' }] },
      { status: 'interrupted', error: null, items: [
        { type: 'userMessage' },
        { type: 'commandExecution', command: 'sleep 9', status: 'failed' },
        { type: 'commandExecution', command: 'ls', status: 'completed', aggregatedOutput: 'a.ts', exitCode: 0 },
      ] },
      { status: 'completed' },
    ])
  })

  it('piThread 不冒充 codex/claude 的归属字段', () => {
    const thread = piThread({ id: 's1', cwd: '/work' })
    expect(thread).toMatchObject({
      id: 's1',
      cwd: '/work',
      modelProvider: 'pi',
      cliVersion: 'pi-rpc',
      originator: 'qingcode-next',
      createdAt: 0,
      updatedAt: 0,
    })
    expect(thread.source).toEqual({ custom: 'pi-rpc' })
  })
})

it('maps automatic compactions inside a turn, including failed and aborted ones', () => {
  const start = { type: 'compaction_start', reason: 'threshold' }
  const end = (fields: Record<string, unknown>) => ({ type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false, ...fields })
  const { notes } = replay([
    start, end({ result: { summary: 's', tokensBefore: 150_000, estimatedTokensAfter: 32_000 } }),
    start, end({ errorMessage: 'too long' }),
    start, end({ aborted: true }),
  ])
  expect(notes.map((n) => n.method)).toEqual(Array.from({ length: 3 }, () => ['item/started', 'item/completed']).flat())
  const items = notes.map((n) => n.params.item as { id: string })
  expect(items.filter((_, index) => index % 2)).toMatchObject([
    { type: 'contextCompaction', status: 'completed', tokensBefore: 150_000, tokensAfter: 32_000 },
    { status: 'failed' }, { status: 'interrupted' },
  ])
  expect(new Set(items.map(({ id }) => id)).size).toBe(3)
})
