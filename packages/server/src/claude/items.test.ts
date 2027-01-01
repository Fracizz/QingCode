import { describe, expect, it } from 'vitest'
import {
  emptyMapState,
  finishPendingItems,
  mapSdkMessage,
  markToolApproved,
} from './items'
import { fileChangesFromTool, toolResultText, toolUseItem } from './toolItems'
import { unifiedDiff } from '../agentToolDiff'
import type { Json, MapContext, V2Notification } from '../agentV2'

const ctx: MapContext = { threadId: 'thread-1', turnId: 'turn-1', cwd: '/work', now: 1000 }

function notes(message: unknown, state = emptyMapState(), options = {}): V2Notification[] {
  return mapSdkMessage(message, ctx, state, options).notifications
}

function methods(list: V2Notification[]): string[] {
  return list.map((note) => note.method)
}

function streamEvent(type: string, extra: Json): Json {
  return { type: 'stream_event', event: { type, ...extra }, session_id: 'thread-1' }
}

describe('SDK 流式事件 → v2 item', () => {
  it('message_start 固定 messageId，文本增量映射为 agentMessage/delta 并复用同一 itemId', () => {
    let state = emptyMapState()
    let result = mapSdkMessage(streamEvent('message_start', { message: { id: 'msg-1', model: 'actual-v1' } }), ctx, state)
    state = result.state
    result = mapSdkMessage(
      streamEvent('content_block_start', {
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
      ctx,
      state,
    )
    expect(methods(result.notifications)).toEqual(['item/started'])
    state = result.state
    result = mapSdkMessage(
      streamEvent('content_block_delta', {
        index: 0,
        delta: { type: 'text_delta', text: '你好' },
      }),
      ctx,
      state,
    )
    const delta = result.notifications[0]
    expect(delta?.method).toBe('item/agentMessage/delta')
    expect(delta?.params.delta).toBe('你好')
    expect(delta?.params.threadId).toBe('thread-1')
    expect(delta?.params.turnId).toBe('turn-1')
    const itemId = delta?.params.itemId
    state = result.state
    result = mapSdkMessage(streamEvent('content_block_stop', { index: 0 }), ctx, state)
    expect(methods(result.notifications)).toEqual(['item/completed'])
    expect(result.notifications[0]?.params.item).toMatchObject({ text: '你好', model: 'actual-v1' })
    expect((result.notifications[0]?.params.item as Json).id).toBe(itemId)
  })

  it('流式块与完整 assistant 消息描述同一块时 started/completed 各只发一次（两种先后顺序）', () => {
    const run = (assistantFirst: boolean): string[] => {
      let state = emptyMapState()
      const all: string[] = []
      const feed = (msg: Json): void => {
        const r = mapSdkMessage(msg, ctx, state)
        state = r.state
        all.push(...methods(r.notifications))
      }
      const assistant = { type: 'assistant', message: { id: 'msg-1', content: [{ type: 'text', text: '你好' }] }, session_id: 'thread-1' }
      feed(streamEvent('message_start', { message: { id: 'msg-1' } }))
      feed(streamEvent('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }))
      feed(streamEvent('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '你好' } }))
      if (assistantFirst) feed(assistant)
      feed(streamEvent('content_block_stop', { index: 0 }))
      if (!assistantFirst) feed(assistant)
      return all
    }
    expect(run(true)).toEqual(['item/started', 'item/agentMessage/delta', 'item/completed'])
    expect(run(false)).toEqual(['item/started', 'item/agentMessage/delta', 'item/completed'])
  })

  it('SDK 把思考与文本拆成两条 assistant 消息（下标都为 0）时，按类型对应各自的流式块', () => {
    let state = emptyMapState()
    const notes: Array<{ method: string; id: unknown; type: unknown }> = []
    const feed = (msg: Json): void => {
      const r = mapSdkMessage(msg, ctx, state)
      state = r.state
      for (const n of r.notifications) {
        const item = n.params.item as Json | undefined
        notes.push({ method: n.method, id: n.params.itemId, type: item?.type })
      }
    }
    const assistant = (block: Json): Json => ({ type: 'assistant', message: { id: 'msg-2', content: [block] }, session_id: 'thread-1' })
    feed(streamEvent('message_start', { message: { id: 'msg-2' } }))
    feed(streamEvent('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }))
    feed(streamEvent('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: '想' } }))
    feed(assistant({ type: 'thinking', thinking: '想' }))
    feed(streamEvent('content_block_stop', { index: 0 }))
    feed(streamEvent('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }))
    feed(streamEvent('content_block_delta', { index: 1, delta: { type: 'text_delta', text: '答' } }))
    feed(assistant({ type: 'text', text: '答' }))
    feed(streamEvent('content_block_stop', { index: 1 }))
    const lifecycle = notes.filter((n) => n.method === 'item/started' || n.method === 'item/completed')
    expect(lifecycle.map((n) => `${n.method}:${String(n.type)}`)).toEqual([
      'item/started:reasoning',
      'item/completed:reasoning',
      'item/started:agentMessage',
      'item/completed:agentMessage',
    ])
    expect(lifecycle[0]?.id).toBe(lifecycle[1]?.id)
    expect(lifecycle[2]?.id).toBe(lifecycle[3]?.id)
    expect(lifecycle[0]?.id).not.toBe(lifecycle[2]?.id)
  })

  it('thinking 增量映射为 reasoning/summaryTextDelta', () => {
    const state = emptyMapState()
    const mapped = mapSdkMessage(
      streamEvent('content_block_delta', {
        index: 1,
        delta: { type: 'thinking_delta', thinking: '先想一想' },
      }),
      ctx,
      state,
    )
    expect(mapped.notifications[0]).toEqual({
      method: 'item/reasoning/summaryTextDelta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: expect.any(String),
        delta: '先想一想',
        summaryIndex: 0,
      },
    })
    expect(mapped.state.blockKinds[mapped.notifications[0]?.params.itemId as string]).toBe(
      'thinking',
    )
  })

  it('签名 / 工具参数增量不产生多余通知', () => {
    expect(
      notes(
        streamEvent('content_block_delta', {
          index: 0,
          delta: { type: 'signature_delta', signature: 'x' },
        }),
      ),
    ).toEqual([])
    expect(
      notes(
        streamEvent('content_block_delta', {
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{}' },
        }),
      ),
    ).toEqual([])
  })
})

describe('assistant / user 完整消息 → v2 item', () => {
  it('text 与 thinking 内容块各发 started + completed，且与流事件共用 itemId', () => {
    const message = {
      type: 'assistant',
      message: {
        id: 'msg-2',
        role: 'assistant',
        content: [
          { type: 'text', text: '最终答案' },
          { type: 'thinking', thinking: '推理过程' },
        ],
      },
    }
    const mapped = notes(message)
    expect(methods(mapped)).toEqual([
      'item/started',
      'item/completed',
      'item/started',
      'item/completed',
    ])
    expect((mapped[0]?.params.item as Json).type).toBe('agentMessage')
    expect((mapped[1]?.params.item as Json).text).toBe('最终答案')
    expect((mapped[2]?.params.item as Json).type).toBe('reasoning')
    expect((mapped[3]?.params.item as Json).summary).toEqual(['推理过程'])
  })

  it('Bash tool_use → commandExecution，tool_result → completed 带输出与退出码', () => {
    let state = emptyMapState()
    const started = mapSdkMessage(
      {
        type: 'assistant',
        message: {
          id: 'msg-3',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'tu-1',
              name: 'Bash',
              input: { command: 'echo qn-ok', cwd: '/work' },
            },
          ],
        },
      },
      ctx,
      state,
    )
    state = started.state
    expect(methods(started.notifications)).toEqual(['item/started'])
    const item = started.notifications[0]?.params.item as Json
    expect(item.type).toBe('commandExecution')
    expect(item.command).toBe('echo qn-ok')
    expect(item.cwd).toBe('/work')
    expect(item.status).toBe('inProgress')

    const completed = mapSdkMessage(
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu-1',
              content: 'qn-ok',
              is_error: false,
            },
          ],
        },
      },
      ctx,
      state,
    )
    expect(methods(completed.notifications)).toEqual(['item/completed'])
    const done = completed.notifications[0]?.params.item as Json
    expect(done.id).toBe(item.id)
    expect(done.aggregatedOutput).toBe('qn-ok')
    expect(done.exitCode).toBe(0)
    expect(done.status).toBe('completed')
  })

  it('tool_result.is_error 让命令变成 failed / 退出码 1', () => {
    const result = mapSdkMessage(
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-2', content: 'boom', is_error: true }],
        },
      },
      ctx,
      emptyMapState(),
    )
    const item = result.notifications[0]?.params.item as Json
    expect(item.status).toBe('failed')
    expect(item.success).toBe(false)
  })

  it('未知工具 → dynamicToolCall，mcp 工具 → mcpToolCall，都带工具名与参数摘要', () => {
    const other = toolUseItem('i1', 'Read', { file_path: '/work/a.ts' }, '/work')
    expect(other.type).toBe('dynamicToolCall')
    expect(other.tool).toBe('Read')
    expect(String(other.summary)).toContain('Read')
    const mcp = toolUseItem('i2', 'mcp__demo__lookup', { q: 1 }, '/work')
    expect(mcp.type).toBe('mcpToolCall')
    expect(mcp.server).toBe('demo')
    expect(mcp.tool).toBe('lookup')
  })

  it.each(['Agent', 'Task'])('标记 Claude 的 %s 子代理委派', (name) => {
    const options = { description: '检查文档', subagent_type: 'general-purpose' }
    expect(toolUseItem('i1', name, options, '/work')).toMatchObject({
      type: 'dynamicToolCall', namespace: 'claude', tool: name, arguments: options, status: 'inProgress',
    })
  })

  it('历史回放才生成 userMessage，实时流忽略普通用户文本', () => {
    const user = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: '请回答' }] },
    }
    expect(notes(user)).toEqual([])
    expect(methods(notes(user, emptyMapState(), { includeUserText: true }))).toEqual([
      'item/started',
      'item/completed',
    ])
  })
})

describe('文件改动 diff', () => {
  it('Write / Edit / MultiEdit / NotebookEdit 生成统一 diff 与路径', () => {
    const write = fileChangesFromTool('Write', { file_path: 'a.ts', content: 'hello\n' })
    expect(write[0]).toMatchObject({ path: 'a.ts', kind: { type: 'add' } })
    expect(String(write[0]?.diff)).toContain('+hello')

    const edit = fileChangesFromTool('Edit', {
      file_path: 'b.ts',
      old_string: 'old',
      new_string: 'new',
    })
    expect(edit[0]).toMatchObject({ path: 'b.ts', kind: { type: 'update', move_path: null } })
    expect(String(edit[0]?.diff)).toContain('-old')
    expect(String(edit[0]?.diff)).toContain('+new')

    const multi = fileChangesFromTool('MultiEdit', {
      file_path: 'c.ts',
      edits: [
        { old_string: 'a', new_string: 'b' },
        { old_string: 'c', new_string: 'd' },
      ],
    })
    expect(String(multi[0]?.diff)).toContain('+d')

    const notebook = fileChangesFromTool('NotebookEdit', {
      notebook_path: 'n.ipynb',
      new_source: 'cell',
    })
    expect(notebook[0]?.path).toBe('n.ipynb')
  })

  it('unifiedDiff 不因空内容抛错；toolResultText 支持字符串与块数组', () => {
    expect(unifiedDiff('x', '', '')).toContain('--- a/x')
    expect(toolResultText('ok')).toBe('ok')
    expect(toolResultText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }])).toBe('a\nb')
  })
})

describe('编辑结果的真实补丁', () => {
  const structuredPatch = [{ oldStart: 40, oldLines: 1, newStart: 40, newLines: 1, lines: ['-a', '+b'] }]
  const run = (name: string, input: Json, extra: Json, block: Json = {}) => {
    const { state } = mapSdkMessage({ type: 'assistant', message: { id: 'm', content: [{ type: 'tool_use', id: 'e', name, input }] } },
      ctx, emptyMapState())
    const done = notes({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'e', content: 'ok', ...block }] }, ...extra }, state)
    return { before: state.toolItems.e!.changes, after: (done.at(-1)!.params.item as Json).changes }
  }

  it('用真实行号的补丁和类型替换预览', () => {
    expect(run('Edit', { file_path: 'f', old_string: 'a', new_string: 'b' }, { tool_use_result: { filePath: '/work/f', structuredPatch } }).after)
      .toEqual([{ path: 'f', kind: { type: 'update', move_path: null }, authoritativeDiff: true,
        diff: expect.stringContaining('@@ -40,1 +40,1 @@') }])
    expect(run('Write', { file_path: 'f', content: 'b' }, { tool_use_result: { type: 'update', filePath: 'f', structuredPatch } }).after)
      .toMatchObject([{ kind: { type: 'update' }, authoritativeDiff: true }])
  })

  it('新建文件保留全文预览', () => {
    const { before, after } = run('Write', { file_path: 'f', content: 'b' }, { tool_use_result: { type: 'create', filePath: 'f', structuredPatch: [] } })
    expect(after).toEqual(before)
  })

  it('结果缺失、形状不符、报错或无法确定归属时保持预览', () => {
    const input = { file_path: 'f', old_string: 'a', new_string: 'b' }
    for (const extra of [{}, { tool_use_result: 'ok' }, { tool_use_result: { filePath: 'f', structuredPatch: [{}] } }]) {
      const { before, after } = run('Edit', input, extra)
      expect(after).toEqual(before)
    }
    const result = { filePath: 'f', structuredPatch }
    const failed = run('Edit', input, { tool_use_result: result }, { is_error: true })
    expect(failed.after).toEqual(failed.before)
    const several = run('Edit', input, { tool_use_result: result, message: { content: [
      { type: 'tool_result', tool_use_id: 'x', content: 'ok' }, { type: 'tool_result', tool_use_id: 'e', content: 'ok' }] } })
    expect(several.after).toEqual(several.before)
  })

  it('覆盖写入没有真实补丁时不给预览，避免把整份新内容当成新增', () => {
    for (const structuredPatch of [[], undefined]) {
      expect(run('Write', { file_path: 'f', content: 'b' }, { tool_use_result: { type: 'update', filePath: 'f', structuredPatch } }).after)
        .toEqual([{ path: 'f', kind: { type: 'update', move_path: null }, diff: '' }])
    }
  })
})

describe('转入后台的工具', () => {
  const launch = (name: string, details: unknown, results = ['a']) => {
    const { state } = mapSdkMessage({ type: 'assistant', message: { id: 'm', content: [{ type: 'tool_use', id: 'a', name, input: {} }] } },
      ctx, emptyMapState())
    return mapSdkMessage({ type: 'user', tool_use_result: details, message: { content:
      results.map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' })) } }, ctx, state).state
  }

  it('命令和子代理的启动回执带标记，子代理之后的活动更新仍保留', () => {
    expect(launch('Bash', { backgroundTaskId: 'task' }).toolItems.a).toMatchObject({ status: 'completed', background: true })
    const agent = launch('Agent', { status: 'async_launched' })
    expect(agent.toolItems.a).toMatchObject({ status: 'completed', background: true })
    expect(notes({ type: 'assistant', parent_tool_use_id: 'a', message: { content: [{ type: 'tool_use', id: 'inner', name: 'Read', input: {} }] } }, agent)
      .at(-1)!.params.item).toMatchObject({ background: true, activity: [{ id: 'inner' }] })
  })

  it('普通结果、其他工具或一条消息里有多个结果时不标记', () => {
    for (const [name, details, results] of [
      ['Bash', undefined], ['Bash', 'ok'], ['Bash', { stdout: '' }], ['Agent', { status: 'completed' }],
      ['Read', { backgroundTaskId: 'task', status: 'async_launched' }],
      ['Bash', { backgroundTaskId: 'task' }, ['a', 'x']], ['Agent', { status: 'async_launched' }, ['x', 'a']],
    ] as [string, unknown, string[]?][]) expect(launch(name, details, results).toolItems.a).not.toHaveProperty('background')
  })
})

describe('markToolApproved', () => {
  const started = (name: string) => mapSdkMessage({ type: 'assistant', message: { id: 'm', content: [
    { type: 'tool_use', id: 'a', name, input: {} }] } }, ctx, emptyMapState()).state
  const result = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }] } }

  it('完成时带上答复时间，未经审批的工具没有', () => {
    const completed = (state: ReturnType<typeof started>) => notes(result, state).at(-1)!.params.item
    expect(completed(markToolApproved(started('Bash'), 'a', 5000))).toMatchObject({ status: 'completed', startedAtMs: 5000 })
    expect(completed(started('Bash'))).not.toHaveProperty('startedAtMs')
  })

  it('子代理卡片收到内部活动后仍保留答复时间', () => {
    const state = mapSdkMessage({ type: 'assistant', parent_tool_use_id: 'a', message: { content: [
      { type: 'tool_use', id: 'inner', name: 'Read', input: {} }] } }, ctx, markToolApproved(started('Agent'), 'a', 5000)).state
    expect(state.toolItems.a).toMatchObject({ startedAtMs: 5000, activity: [{ id: 'inner' }] })
  })

  it('没有对应条目或条目已结束时原样返回', () => {
    const state = started('Bash')
    expect(markToolApproved(state, 'missing', 5000)).toBe(state)
    const done = mapSdkMessage(result, ctx, state).state
    expect(markToolApproved(done, 'a', 5000)).toBe(done)
  })
})

describe('result / rate_limit_event / turn 收尾', () => {
  it('MCP 截图随工具结果下发，turn/completed 里不再重复', () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }
    const started = mapSdkMessage({ type: 'assistant', message: { id: 'm', content: [
      { type: 'tool_use', id: 'a', name: 'mcp__browser__shot', input: {} }] } }, ctx, emptyMapState()).state
    const done = mapSdkMessage({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: [image] }] } }, ctx, started)
    expect(done.notifications.at(-1)!.params.item).toMatchObject({
      contentItems: [{ type: 'text', text: '' }, { type: 'inputImage', imageUrl: 'data:image/png;base64,AA==' }] })
    const turn = notes({ type: 'result', subtype: 'success' }, done.state).find((note) => note.method === 'turn/completed')!.params.turn as Json
    expect(JSON.stringify(turn)).toContain('mcp__browser__shot')
    expect(JSON.stringify(turn)).not.toContain('base64')
  })

  it('success → turn/completed completed + tokenUsage（含成本估算）', () => {
    const mapped = notes({
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 1234,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2 },
      total_cost_usd: 0.012,
      result: '你好',
    })
    expect(methods(mapped)).toEqual(['turn/completed', 'thread/tokenUsage/updated'])
    const turn = mapped[0]?.params.turn as Json
    expect(turn.status).toBe('completed')
    expect(turn.id).toBe('turn-1')
    expect(turn.durationMs).toBe(1234)
    const usage = mapped[1]?.params.tokenUsage as Json
    expect((usage.total as Json).totalTokens).toBe(17)
    expect(usage.estimatedCostUsd).toBe(0.012)
    expect(usage.estimated).toBe(true)
  })

  it('子代理结束时带上 token、工具次数和用时，转入后台的由结束通知补上', () => {
    const start = (id: string) => ({ type: 'assistant', message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name: 'Agent', input: { description: '检查' } }] } })
    const finish = (id: string, result: Json) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, tool_use_result: result })
    const usageOf = (result: { notifications: { method: string; params: Json }[] }) =>
      result.notifications.map(({ params }) => (params.item as Json | undefined)?.agentUsage).find(Boolean)
    let result = mapSdkMessage(start('front'), ctx, emptyMapState())
    result = mapSdkMessage(finish('front', { status: 'completed', totalTokens: 900, totalToolUseCount: 3, totalDurationMs: 4000 }), ctx, result.state)
    expect(usageOf(result)).toEqual({ tokens: 900, toolCalls: 3, durationMs: 4000 })
    result = mapSdkMessage(start('back'), ctx, result.state)
    result = mapSdkMessage(finish('back', { status: 'async_launched' }), ctx, result.state)
    expect(usageOf(result)).toBeUndefined()
    result = mapSdkMessage({ type: 'system', subtype: 'task_notification', task_id: 't', tool_use_id: 'back', status: 'completed', summary: '完成',
      usage: { total_tokens: 50, tool_uses: 1, duration_ms: 70 } }, ctx, result.state)
    expect(usageOf(result)).toEqual({ tokens: 50, toolCalls: 1, durationMs: 70 })
  })

  it('每次主代理调用实时上报上下文占用，result 带上窗口并跨轮保留', () => {
    const usage = (total: number) => ({ input_tokens: total - 100, output_tokens: 100, cache_read_input_tokens: 0 })
    const assistant = (total: number, extra: Json = {}) => ({
      type: 'assistant', message: { id: `msg-${total}`, content: [], usage: usage(total) }, ...extra,
    })
    let state = emptyMapState()
    let result = mapSdkMessage(assistant(1000), ctx, state)
    const live = result.notifications.find((note) => note.method === 'thread/tokenUsage/updated')?.params.tokenUsage as Json
    expect((live.last as Json).totalTokens).toBe(1000)
    expect(live.modelContextWindow).toBeNull()
    state = result.state
    // 子代理的调用和重复计数都不上报。
    expect(methods(mapSdkMessage(assistant(5000, { parent_tool_use_id: 'tool-1' }), ctx, state).notifications)).toEqual([])
    expect(methods(mapSdkMessage(assistant(1000), ctx, state).notifications)).toEqual([])
    result = mapSdkMessage({
      type: 'result', subtype: 'success', usage: usage(9000), total_cost_usd: 0.1,
      modelUsage: { 'claude-haiku': { contextWindow: 100_000 }, 'claude-opus': { contextWindow: 200_000 } },
    }, ctx, state)
    const final = result.notifications.at(-1)?.params.tokenUsage as Json
    expect((final.last as Json).totalTokens).toBe(1000)
    expect((final.total as Json).totalTokens).toBe(9000)
    expect(final.modelContextWindow).toBe(200_000)
    const next = mapSdkMessage(assistant(2000), ctx, emptyMapState(undefined, result.state.contextWindow)).notifications
    expect((next[0]?.params.tokenUsage as Json).modelContextWindow).toBe(200_000)
  })

  it('区分执行中断与执行失败，并保留所有错误原文', () => {
    const interrupted = notes({ type: 'result', subtype: 'error_during_execution', errors: [] })
    expect((interrupted[0]?.params.turn as Json).status).toBe('interrupted')
    const failed = notes({
      type: 'result',
      subtype: 'error_max_turns',
      errors: ['达到最大轮次'],
      usage: {},
    })
    expect((failed[0]?.params.turn as Json).status).toBe('failed')
    expect(((failed[0]?.params.turn as Json).error as Json).message).toBe('达到最大轮次')
    const upstream = { type: 'result', subtype: 'error_during_execution', errors: ['429 Too Many Requests', 'request_id=req-123'] }
    expect(notes(upstream)[0]?.params.turn).toMatchObject({
      status: 'failed', error: { message: '429 Too Many Requests\nrequest_id=req-123' },
    })
    expect(mapSdkMessage(upstream, ctx, emptyMapState(), { interrupted: true }).notifications[0]?.params.turn)
      .toMatchObject({ status: 'interrupted', error: null })
  })

  it('把公开的 API 重试通知及其状态码和错误类型转成轮次错误', () => {
    const [retry] = notes({ type: 'system', subtype: 'api_retry', error_status: 429, error: 'rate_limit',
      attempt: 2, max_retries: 5, retry_delay_ms: 6100 })
    expect(retry).toMatchObject({ method: 'error', params: {
      threadId: ctx.threadId, turnId: ctx.turnId, willRetry: true, error: { message: '429: rate_limit' },
      retry: { attempt: 2, maxAttempts: 5, delayMs: 6100 },
    } })
  })

  it('rate_limit_event → account/rateLimits/updated 的 primary 利用率与重置时间', () => {
    const mapped = notes({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed_warning',
        rateLimitType: 'five_hour',
        utilization: 0.9,
        resetsAt: 1_800_000_000,
      },
    })
    expect(methods(mapped)).toEqual(['account/rateLimits/updated'])
    const snapshot = mapped[0]?.params.rateLimits as Json
    expect(snapshot.primary).toEqual({
      usedPercent: 90,
      windowDurationMins: 300,
      resetsAt: 1_800_000_000,
    })
  })

  it('finishPendingItems 把仍在 inProgress 的 item 收尾，且不修改传入 state', () => {
    const state = emptyMapState()
    const started = mapSdkMessage(
      {
        type: 'assistant',
        message: {
          id: 'm',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu', name: 'Bash', input: { command: 'sleep 1' } },
          ],
        },
      },
      ctx,
      state,
    )
    expect(state.order).toEqual([])
    const finished = finishPendingItems(ctx, started.state, 'failed')
    expect(finished).toHaveLength(1)
    expect((finished[0]?.params.item as Json).status).toBe('failed')
  })

  it('没有结果的 ExitPlanMode 收尾时记为 failed，不让客户端当成已批准', () => {
    const started = mapSdkMessage(
      {
        type: 'assistant',
        message: {
          id: 'm',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'plan', name: 'ExitPlanMode', input: { plan: '步骤' } }],
        },
      },
      ctx,
      emptyMapState(),
    )
    const finished = finishPendingItems(ctx, started.state, 'completed')
    expect(finished).toHaveLength(1)
    expect((finished[0]?.params.item as Json).status).toBe('failed')
  })
})

describe('纯函数杂项', () => {
  it('旧版 CLI 的本地命令输出显示为回复', () => {
    const mapped = mapSdkMessage({ type: 'system', subtype: 'local_command_output', content: '用量 10%', uuid: 'out' }, ctx, emptyMapState())
    expect(mapped.notifications).toMatchObject([{ method: 'item/completed', params: { item: { type: 'agentMessage', id: 'out', text: '用量 10%' } } }])
  })

  it('无法识别的消息返回空通知且保持 state 引用不变', () => {
    const state = emptyMapState()
    const mapped = mapSdkMessage(null, ctx, state)
    expect(mapped.notifications).toEqual([])
    expect(mapped.state).not.toBe(state)
    expect(state.nextItem).toBe(0)
  })
})

describe('context compaction', () => {
  const status = (fields: Json) => ({ type: 'system', subtype: 'status', ...fields })
  const boundary = (pre: number, post?: number) => ({ type: 'system', subtype: 'compact_boundary', uuid: `b-${pre}`,
    compact_metadata: { trigger: 'auto', pre_tokens: pre, ...(post ? { post_tokens: post } : {}) } })
  const run = (messages: unknown[], options = {}) => {
    let state = emptyMapState()
    const notifications = messages.flatMap((message) => {
      const mapped = mapSdkMessage(message, ctx, state, options)
      state = mapped.state
      return mapped.notifications
    })
    return { state, items: notifications.filter((n) => n.method.startsWith('item/')).map((n) => [n.method, n.params.item]) }
  }

  it('gives every automatic compaction in a turn its own row and token counts', () => {
    const { items } = run([
      status({ status: 'compacting' }), boundary(381_518, 33_676), status({ status: null, compact_result: 'success' }),
      // The summary message that follows must not add a second row.
      { type: 'user', uuid: 'summary', isCompactSummary: true, message: { role: 'user', content: 'summary' } },
      status({ status: 'compacting' }), boundary(370_000),
    ])
    expect(items).toEqual([
      ['item/started', { type: 'contextCompaction', id: 'turn-1-compact', status: 'inProgress' }],
      ['item/completed', { type: 'contextCompaction', id: 'turn-1-compact', status: 'completed', tokensBefore: 381_518, tokensAfter: 33_676 }],
      ['item/started', { type: 'contextCompaction', id: 'turn-1-compact-2', status: 'inProgress' }],
      ['item/completed', { type: 'contextCompaction', id: 'turn-1-compact-2', status: 'completed' }],
    ])
  })

  it.each([[{}, 'failed'], [{ interrupted: true }, 'interrupted']])('does not report a failed compaction as done (%o)', (options, expected) => {
    const { items } = run([status({ status: 'compacting' }), status({ status: null, compact_result: 'failed' })], options)
    expect(items.at(-1)).toMatchObject(['item/completed', { status: expected }])
  })
})
