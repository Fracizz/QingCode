import { describe, expect, it, vi } from 'vitest'
import {
  errorDisplayText,
  forkLatestHistory,
  interruptTurn,
  listModels,
  listSkills,
  listThreads,
  openThreadHistory,
  readLatestEndedTurnId,
  readSubagentThread,
  readThread,
  readThreadHistoryPage,
  resumeThread,
  sendText,
  startThread,
} from './api'
import type { CodexRpcLike } from './api'
import { CodexRpcError } from './rpc'

type Call = { method: string; params: unknown }

function fakeRpc(): { rpc: CodexRpcLike; calls: Call[] } {
  const calls: Call[] = []
  const rpc = {
    request: async (method: string, params: unknown) => {
      calls.push({ method, params })
      return { ok: true }
    },
  } as unknown as CodexRpcLike
  return { rpc, calls }
}

describe('codex api', () => {
  it('构造线程与对话请求参数', async () => {
    const { rpc, calls } = fakeRpc()

    await listThreads(rpc, '/repo')
    await listThreads(rpc)
    await startThread(rpc, { cwd: '/repo' })
    await resumeThread(rpc, 'thread-1')
    await readThread(rpc, 'thread-1')
    await sendText(rpc, 'thread-1', '你好')
    await sendText(rpc, 'thread-1', '继续', { model: 'gpt-x', effort: 'high', serviceTier: null })
    await interruptTurn(rpc, 'thread-1', 'turn-1')

    expect(calls).toEqual([
      { method: 'thread/list', params: { cwd: '/repo', sortKey: 'updated_at' } },
      { method: 'thread/list', params: { sortKey: 'updated_at' } },
      { method: 'thread/start', params: { cwd: '/repo' } },
      { method: 'thread/resume', params: { threadId: 'thread-1' } },
      { method: 'thread/read', params: { threadId: 'thread-1', includeTurns: true } },
      {
        method: 'turn/start',
        params: {
          threadId: 'thread-1',
          input: [{ type: 'text', text: '你好', text_elements: [] }],
        },
      },
      {
        method: 'turn/start',
        params: {
          threadId: 'thread-1',
          input: [{ type: 'text', text: '继续', text_elements: [] }],
          model: 'gpt-x',
          effort: 'high',
          serviceTier: null,
        },
      },
      { method: 'turn/interrupt', params: { threadId: 'thread-1', turnId: 'turn-1' } },
    ])
  })

  it('跨页列出历史，保留项目过滤并去除重叠的会话', async () => {
    const calls: unknown[] = []
    const pages: string[][] = []
    const rpc = {
      request: async (_method: string, params: { cursor?: string }) => {
        calls.push(params)
        return params.cursor
          ? { data: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], nextCursor: null }
          : { data: [{ id: 'a' }], nextCursor: 'p2' }
      },
    } as CodexRpcLike

    const { data } = await listThreads(rpc, ['/repo', '/other'], 2, {
      archived: true,
      onPage: (threads) => pages.push(threads.map(({ id }) => id)),
    })
    expect(data.map((thread) => thread.id)).toEqual(['a', 'b'])
    expect(pages).toEqual([['a'], ['b']])
    expect(calls).toEqual([
      { cwd: ['/repo', '/other'], sortKey: 'updated_at', limit: 2, archived: true },
      { cwd: ['/repo', '/other'], sortKey: 'updated_at', limit: 1, cursor: 'p2', archived: true },
    ])
  })

  it('合并空会话 ID 时排除后续页已列出正文的会话', async () => {
    const rpc = {
      request: async (_method: string, params: { cursor?: string }) => params.cursor
        ? { data: [{ id: 'sent' }] }
        : { data: [], emptySessionIds: ['empty', 'sent', 'empty', null], nextCursor: 'next' },
    } as CodexRpcLike
    expect(await listThreads(rpc)).toMatchObject({ data: [{ id: 'sent' }], emptySessionIds: ['empty'] })
  })

  it('归档查询取消后不请求下一页', async () => {
    const controller = new AbortController()
    let requests = 0
    const rpc = {
      request: async () => {
        requests++
        return { data: [{ id: 'first' }], nextCursor: 'next' }
      },
    } as CodexRpcLike
    await expect(listThreads(rpc, undefined, undefined, {
      archived: true, signal: controller.signal, onPage: () => controller.abort(),
    })).rejects.toMatchObject({ name: 'AbortError' })
    expect(requests).toBe(1)
  })

  it('整份历史超限时缩小单页，按时间顺序恢复完整条目', async () => {
    const oversize = new CodexRpcError('对话数据超过传输大小上限', -32000, 'response_too_large')
    const calls: Call[] = []
    const rpc = {
      request: async (method: string, params: { excludeTurns?: boolean; limit?: number; cursor?: string }) => {
        calls.push({ method, params })
        if (method === 'thread/resume') {
          if (!params.excludeTurns) throw oversize
          return { thread: { id: 'long', turns: [] }, model: 'current' }
        }
        if (params.limit === 20) throw oversize
        const older = { id: 'older', items: [] }
        const newer = { id: 'newer', items: [{ id: 'reply', text: '完整内容' }] }
        return params.cursor
          ? { data: [older, newer], nextCursor: null }
          : { data: [older], nextCursor: 'newer-page' }
      },
    } as unknown as CodexRpcLike

    await expect(resumeThread(rpc, 'long')).resolves.toMatchObject({
      thread: { turns: [{ id: 'older' }, { id: 'newer', items: [{ text: '完整内容' }] }] },
      model: 'current',
    })
    expect(calls).toEqual([
      { method: 'thread/resume', params: { threadId: 'long' } },
      { method: 'thread/resume', params: { threadId: 'long', excludeTurns: true } },
      { method: 'thread/turns/list', params: { threadId: 'long', limit: 20, cursor: null, sortDirection: 'asc', itemsView: 'full' } },
      { method: 'thread/turns/list', params: { threadId: 'long', limit: 10, cursor: null, sortDirection: 'asc', itemsView: 'full' } },
      { method: 'thread/turns/list', params: { threadId: 'long', limit: 10, cursor: 'newer-page', sortDirection: 'asc', itemsView: 'full' } },
    ])
  })

  it('切走会话后停止读取后续历史页', async () => {
    let current = true
    const calls: Call[] = []
    const rpc = {
      request: async (method: string, params: { includeTurns?: boolean }) => {
        calls.push({ method, params })
        if (params.includeTurns) throw new CodexRpcError('超限', -32000, 'response_too_large')
        if (method === 'thread/read') return { thread: { id: 'long', turns: [] } }
        current = false
        return { data: [], nextCursor: 'next-page' }
      },
    } as unknown as CodexRpcLike

    await expect(readThread(rpc, 'long', () => current)).rejects.toThrow('已取消打开对话')
    expect(calls.map((call) => call.method)).toEqual(['thread/read', 'thread/read', 'thread/turns/list'])
  })

  it('先读取最近一页，只有用户继续查看才请求早期轮次', async () => {
    const calls: Call[] = []
    const turns = Array.from({ length: 40 }, (_, index) => ({ id: `turn-${index + 1}` }))
    const rpc = {
      request: async (method: string, params: { cursor?: string; limit: number }) => {
        calls.push({ method, params })
        if (method === 'thread/resume') return { thread: { id: 'long', turns: [] }, turnsBackwardsCursor: 'latest' }
        return params.cursor === 'latest'
          ? { data: turns.slice(-params.limit).reverse(), nextCursor: 'older' }
          : { data: turns.slice(0, 8).reverse(), nextCursor: null }
      },
    } as unknown as CodexRpcLike
    const result = await openThreadHistory(rpc, 'long', 'resume')
    expect(result.thread.turns).toEqual(turns.slice(8))
    expect(calls).toEqual([
      { method: 'thread/resume', params: { threadId: 'long', excludeTurns: true } },
      { method: 'thread/turns/list', params: { threadId: 'long', cursor: 'latest', limit: 32, sortDirection: 'desc', itemsView: 'full' } },
    ])
    const earlier = await readThreadHistoryPage(rpc, 'long', result.earlier)
    expect(earlier).toEqual({ turns: turns.slice(0, 8), earlier: null })
    expect(calls.at(-1)).toMatchObject({ params: { cursor: 'older' } })
  })

  it.each(['resume', 'read'] as const)('%s 随元数据带回首页，保留早期游标且不重复读取', async (mode) => {
    const request = vi.fn(async (_method: string, _params: unknown) => ({
      thread: { id: 'chat', turns: [] }, model: 'saved', reasoningEffort: 'high', serviceTier: 'fast',
      turnsBackwardsCursor: 'latest',
      qingcodeHistoryPage: { result: { data: [{ id: 'b' }, { id: 'a' }], nextCursor: 'older' } },
    }))
    const opened = await openThreadHistory({ request } as unknown as CodexRpcLike, 'chat', mode, undefined, 'short', { includeFirstPage: true })
    expect(request).toHaveBeenCalledExactlyOnceWith('thread/' + mode, {
      threadId: 'chat', ...(mode === 'resume' ? { excludeTurns: true } : { includeTurns: false }), qingcodeHistoryPageSize: 8,
    })
    expect(opened).toMatchObject({
      thread: { turns: [{ id: 'a' }, { id: 'b' }], model: 'saved', reasoningEffort: 'high', serviceTier: 'fast' },
      earlier: { turns: 'older' },
    })
  })

  it.each([
    { name: '旧服务未附首页', first: undefined, limit: 8 },
    { name: '首页过大', first: { error: { code: -32000, message: '超限', data: 'response_too_large' } }, limit: 4 },
  ])('$name 时从恢复游标继续读取', async ({ first, limit }) => {
    const request = vi.fn(async (method: string, _params: unknown) => method === 'thread/resume'
      ? { thread: { id: 'chat', turns: [] }, turnsBackwardsCursor: 'from-resume', qingcodeHistoryPage: first }
      : { data: [{ id: 'only' }], nextCursor: null })
    const opened = await openThreadHistory({ request } as unknown as CodexRpcLike, 'chat', 'resume', undefined, 'short', { includeFirstPage: true })
    expect(request).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenLastCalledWith('thread/turns/list', {
      threadId: 'chat', cursor: 'from-resume', limit, sortDirection: 'desc', itemsView: 'full',
    })
    expect(opened.thread.turns).toEqual([{ id: 'only' }])
  })

  it('目标已确认 Agent 不支持分页时直接读取旧版历史', async () => {
    const request = vi.fn(async (method: string, _params: unknown) => method === 'thread/resume'
      ? { thread: { id: 'chat', turns: [] }, qingcodeHistoryPage: { error: { code: -32601, message: '不支持' } } }
      : { thread: { id: 'chat', turns: [{ id: 'legacy' }] } })
    const opened = await openThreadHistory({ request } as unknown as CodexRpcLike, 'chat', 'resume', undefined, 'short', { includeFirstPage: true })
    expect(request).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenLastCalledWith('thread/read', { threadId: 'chat', includeTurns: true })
    expect(opened.thread.turns).toEqual([{ id: 'legacy' }])
  })

  it.each(['resume', 'read'] as const)('通过 %s 打开仍加载在 Codex 中的未保存对话', async (mode) => {
    const thread = { id: 'fresh', status: { type: 'idle' }, turns: [] }
    const request = vi.fn(async (method: string) => {
      if (method === 'thread/resume') throw new CodexRpcError('no rollout found for thread id fresh', -32600)
      if (method === 'thread/read') return { thread }
      throw new CodexRpcError('thread fresh is not materialized yet; thread/turns/list is unavailable before first user message', -32600)
    })
    await expect(openThreadHistory({ request } as CodexRpcLike, thread.id, mode)).resolves.toEqual({ thread, earlier: null })
    expect(request.mock.calls.map(([method]) => method)).toEqual(mode === 'resume'
      ? ['thread/resume', 'thread/read', 'thread/turns/list']
      : ['thread/read', 'thread/turns/list'])
  })

  it('恢复失败后即使旧历史可读，也不把旧对话当作已恢复', async () => {
    const missing = new CodexRpcError('no rollout found for thread id history', -32600)
    const thread = { id: 'history', status: { type: 'notLoaded' }, turns: [] }
    const request = vi.fn(async (method: string) => {
      if (method === 'thread/resume') throw missing
      if (method === 'thread/read') return { thread }
      return { data: [{ id: 'saved-turn' }], nextCursor: null }
    })
    const rpc = { request } as CodexRpcLike
    await expect(openThreadHistory(rpc, thread.id, 'resume')).rejects.toBe(missing)
    await expect(openThreadHistory(rpc, thread.id, 'read')).resolves.toMatchObject({ thread: { turns: [{ id: 'saved-turn' }] } })
    request.mockClear()
    await expect(openThreadHistory(rpc, thread.id, 'resume', undefined, 'short', { allowReadOnly: true }))
      .resolves.toMatchObject({ thread: { turns: [{ id: 'saved-turn' }] }, readOnly: true })
    expect(request.mock.calls.map(([method]) => method)).toEqual(['thread/resume', 'thread/read', 'thread/turns/list'])
  })

  it('单轮超出帧上限时按条目向前分页并继续早期轮次', async () => {
    const calls: Call[] = []
    const rpc = {
      request: async (method: string, params: { cursor?: string; itemsView?: string }) => {
        calls.push({ method, params })
        if (method === 'thread/turns/list') {
          if (params.cursor === 'previous-turn') return { data: [{ id: 'previous' }], nextCursor: null }
          if (params.itemsView === 'full') throw new CodexRpcError('超限', -32000, 'response_too_large')
          return { data: [{ id: 'huge', items: [], status: 'completed' }], nextCursor: 'previous-turn' }
        }
        return params.cursor
          ? { data: [{ item: { id: 'first' } }], nextCursor: null }
          : { data: [{ item: { id: 'last' }, completedAtMs: 1_796_000_000_000 }, { item: { id: 'middle' } }], nextCursor: 'more' }
      },
    } as unknown as CodexRpcLike
    const page = await readThreadHistoryPage(rpc, 'long', null)
    expect(page.turns).toMatchObject([{ id: 'huge', items: [{ id: 'middle' }, { id: 'last', completedAtMs: 1_796_000_000_000 }] }])
    expect(calls.map(({ params }) => (params as { limit: number }).limit)).toEqual([32, 16, 8, 4, 2, 1, 1, 24])
    const more = await readThreadHistoryPage(rpc, 'long', page.earlier)
    expect(more).toMatchObject({ turns: [{ items: [{ id: 'first' }] }], earlier: { turns: 'previous-turn' } })
    await expect(readThreadHistoryPage(rpc, 'long', more.earlier)).resolves.toEqual({ turns: [{ id: 'previous' }], earlier: null })
  })

  it('老服务缺少分页方法时使用只读全量兼容路径', async () => {
    const calls: Call[] = []
    const rpc = {
      request: async (method: string, params: unknown) => {
        calls.push({ method, params })
        if (method === 'thread/turns/list') throw new CodexRpcError('未知方法', -32601)
        return { thread: { id: 'legacy', turns: method === 'thread/read' ? [{ id: 'turn' }] : [] } }
      },
    } as unknown as CodexRpcLike
    await expect(openThreadHistory(rpc, 'legacy', 'resume')).resolves.toEqual({
      thread: { id: 'legacy', turns: [{ id: 'turn' }] }, earlier: null,
    })
    expect(calls.at(-1)).toEqual({ method: 'thread/read', params: { threadId: 'legacy', includeTurns: true } })
  })

  it('找分叉点时跳过未结束轮次，必要时继续读取更早的页', async () => {
    const calls: Call[] = []
    const rpc = {
      request: async (method: string, params: { cursor: string | null }) => {
        calls.push({ method, params })
        return params.cursor
          ? { data: [{ id: 'ended', status: 'interrupted' }], nextCursor: 'oldest' }
          : { data: [{ id: 'active', status: 'inProgress' }], nextCursor: 'older' }
      },
    } as unknown as CodexRpcLike
    await expect(readLatestEndedTurnId(rpc, 'history')).resolves.toBe('ended')
    expect(calls).toMatchObject([
      { method: 'thread/turns/list', params: { cursor: null, sortDirection: 'desc', itemsView: 'notLoaded' } },
      { method: 'thread/turns/list', params: { cursor: 'older', sortDirection: 'desc', itemsView: 'notLoaded' } },
    ])
  })

  it('分叉点没有结束记录时省略分叉点重试一次，其他错误不重试', async () => {
    const raw = "lastTurnId 'stale' identifies an in-progress turn"
    const run = async (lastTurnId: string | undefined, message: string) => {
      const calls: unknown[] = []
      const rpc = {
        request: async (_method: string, params: { lastTurnId?: string }) => {
          calls.push(params)
          if (calls.length === 1) throw new CodexRpcError(message, -32600)
          return { thread: { id: 'branch' } }
        },
      } as unknown as CodexRpcLike
      const result = await forkLatestHistory(rpc, 'source', lastTurnId, { ephemeral: true, developerInstructions: '侧聊' })
        .catch((error: Error) => error.message)
      return { calls, result }
    }
    const options = { threadId: 'source', ephemeral: true, excludeTurns: true, developerInstructions: '侧聊' }
    await expect(run('stale', raw)).resolves.toEqual({
      calls: [{ ...options, lastTurnId: 'stale' }, options], result: { thread: { id: 'branch' } },
    })
    await expect(run('stale', '连接已断开')).resolves.toMatchObject({ calls: [{}], result: '连接已断开' })
    await expect(run(undefined, raw)).resolves.toMatchObject({ calls: [options], result: raw })
    expect(errorDisplayText(raw)).toContain('暂时不能从这里创建分支')
    expect(errorDisplayText('连接已断开')).toBe('连接已断开')
  })

  it('旧版服务从全量历史中选出最后一个已结束的轮次', async () => {
    const rpc = {
      request: async (method: string) => {
        if (method === 'thread/turns/list') throw new CodexRpcError('未知方法', -32601)
        return { thread: { id: 'legacy', turns: [
          { id: 'old', status: 'completed' }, { id: 'latest', status: 'completed' }, { id: 'active', status: 'inProgress' },
        ] } }
      },
    } as unknown as CodexRpcLike
    await expect(readLatestEndedTurnId(rpc, 'legacy')).resolves.toBe('latest')
  })

  it('用只读请求加载指定子代理的对话记录', async () => {
    const calls: Call[] = []
    const rpc = {
      request: async (method: string, params: unknown) => {
        calls.push({ method, params })
        return {
          thread: {
            id: 'child', agentNickname: 'Review', status: { type: 'idle' },
            turns: [{ id: 'review', status: 'completed', items: [{ type: 'agentMessage', id: 'reply', text: '检查通过' }] }],
          },
        }
      },
    } as unknown as CodexRpcLike
    await expect(readSubagentThread(rpc, 'child')).resolves.toMatchObject({
      name: 'Review', view: { items: [{ kind: 'agent', text: '检查通过' }] },
    })
    expect(calls).toEqual([{ method: 'thread/read', params: { threadId: 'child', includeTurns: false } }])
    await expect(readSubagentThread(rpc, 'another')).rejects.toThrow('对话与所选对话不一致')
  })

  it('listModels 按游标翻页拼接', async () => {
    const pages: Record<string, unknown> = {
      first: { data: [{ id: 'a' }], nextCursor: 'c1' },
      c1: { data: [{ id: 'b' }], nextCursor: null },
    }
    const seen: unknown[] = []
    const rpc = {
      request: async (_method: string, params: { cursor?: string }) => {
        seen.push(params)
        return pages[params.cursor ?? 'first']
      },
    } as unknown as CodexRpcLike
    const models = await listModels(rpc)
    expect(models.map((model) => model.id)).toEqual(['a', 'b'])
    expect(seen).toEqual([{}, { cursor: 'c1' }])
  })

  it('listSkills 合并多个 cwd 并按名称去重、跳过禁用', async () => {
    const seen: unknown[] = []
    const rpc = {
      request: async (_method: string, params: unknown) => {
        seen.push(params)
        return {
          data: [
            { cwd: '/a', skills: [{ name: 'x', enabled: true }, { name: 'off', enabled: false }], errors: [] },
            { cwd: '/b', skills: [{ name: 'x', enabled: true }, { name: 'y', enabled: true }], errors: [] },
          ],
        }
      },
    } as unknown as CodexRpcLike
    expect((await listSkills(rpc, '/a')).map((s) => s.name)).toEqual(['x', 'y'])
    await listSkills(rpc, '/a', true)
    expect(seen).toEqual([{ cwds: ['/a'] }, { cwds: ['/a'], forceReload: true }])
  })
})


describe('chat_unavailable', () => {
  it('识别顶层、data 里与报错文本中的错误码，并给出引导去终端的文案', async () => {
    const { describeThreadError, isChatUnavailableError } = await import('./api')
    expect(isChatUnavailableError({ code: 'chat_unavailable', message: 'x' })).toBe(true)
    expect(isChatUnavailableError(new CodexRpcError('Claude 只能在终端中使用。', -32021, 'chat_unavailable'))).toBe(true)
    expect(isChatUnavailableError({ code: -32000, message: 'x', data: { code: 'chat_unavailable' } })).toBe(true)
    expect(isChatUnavailableError(new Error('chat_unavailable: claude runs in terminal'))).toBe(true)
    expect(isChatUnavailableError({ code: 'not_found' })).toBe(false)
    expect(describeThreadError('chat_unavailable')).toContain('终端')
    expect(describeThreadError('Claude 只能在终端中使用。')).toContain('请在终端中新建或续接对话')
  })

  it.each([
    ['codex', 'Codex', 'no rollout found for thread id abc'],
    ['claude', 'Claude', '未找到 Claude 对话'],
    ['pi', 'Pi', '未找到 pi 对话'],
  ] as const)('%s 找不到历史时提示检查对应的配置目录', async (agent, label, message) => {
    const { describeMissingThread, describeThreadError, isThreadHistoryMissing } = await import('./api')
    expect(isThreadHistoryMissing(new CodexRpcError(message, -32602))).toBe(true)
    expect(describeThreadError(message)).toContain(`${label} 配置目录`)
    expect(describeMissingThread(agent, '标题')).toContain(`当前 ${label} 找不到「标题」`)
    expect(isThreadHistoryMissing(`${message} 其他`)).toBe(false)
  })
})
