/**
 * bridge 层端到端：注入假的 query 工厂，跑 open → thread/start → turn/start → delta
 * → approval → turn/completed → interrupt，同时验证 seq/回放与 agent host 的中继规则。
 */
import type { Options, PermissionMode, PermissionResult, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { COMPACT_INSTRUCTIONS_LIMIT, PI_SESSION_NOTICE_METHOD, PROMPT_SUGGESTION_METHOD, UNFINISHED_TURN_MESSAGE, type ServerMessage } from '@qn/protocol'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { SendModeHistory } from '../sendModeHistory'
import { AgentHostError, type AgentHostHub } from '../agentHost'
import { AsyncQueue, ClaudeBridge, type ClaudeBridgeOptions, type ClaudeDeps, type QueryLike } from './bridge'
import type { Json } from '../agentV2'
import { ProjectExtraDirs } from '../projectDirs'
import { UnfinishedTurns } from '../unfinishedTurns'
import { ClaudeHistoryCutStore } from './historyCut'
import type { ClaudeAgentsSkills } from './agentsSkills'

const mockSdk = vi.hoisted(() => ({ query: vi.fn<ClaudeDeps['query']>() }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => mockSdk)

class FakeQuery implements QueryLike {
  accountInfo?: QueryLike['accountInfo']
  mcpServerStatus?: QueryLike['mcpServerStatus']
  readonly messages = new AsyncQueue<unknown>()
  readonly permissionChanges: PermissionMode[] = []
  extraCommands: unknown[] = []
  interrupted = 0
  closed = false
  constructor(
    readonly prompt: unknown,
    readonly options: Options | undefined,
  ) {}

  emit(msg: unknown): void {
    this.messages.push(msg)
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return this.messages[Symbol.asyncIterator]()
  }

  async interrupt(): Promise<void> {
    this.interrupted += 1
  }

  async setPermissionMode(mode: PermissionMode): Promise<{ mode?: PermissionMode } | undefined> {
    this.permissionChanges.push(mode)
    return undefined
  }

  async supportedCommands(): Promise<unknown[]> {
    return [{ name: path.basename(this.options?.env?.CLAUDE_CONFIG_DIR ?? 'default'), description: '自定义技能' },
      { name: 'help', builtin: true }, ...this.extraCommands]
  }

  close(): void {
    this.closed = true
    this.messages.close()
  }
}

it('Claude 保留原会话 ID，并在 daemon 重开后从已保存的回退边界重发', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'qn-claude-revision-'))
  const threadId = 'old-1'
  const msg = (uuid: string, role: 'user' | 'assistant', text: string) =>
    ({ uuid, message: { id: uuid, role, content: [{ type: 'text', text }] } })
  const first = [msg('first-user', 'user', '先前问题'), msg('first-reply', 'assistant', '保留的回复')]
  const revised = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  let saved = [...first, msg('old-user', 'user', '旧问题'), msg('old-reply', 'assistant', '旧回复'),
    msg('tail-user', 'user', '后来问题'), msg('tail-reply', 'assistant', '后来回复')]
  const options = { stateDir: dir, getSessionMessages: async () => saved, forkSession: vi.fn() }
  const h = harness(options)
  const reopened = harness(options)
  const read = async (bridge: Harness, id: string) => {
    request(bridge, id, 'thread/read', { threadId, includeTurns: true })
    return (await response(bridge, id)).result as { thread: { turns: { items: Json[] }[] } }
  }
  try {
    await h.bridge.open({})
    request(h, 'cut', 'thread/revert', { threadId, beforeTurnId: 'turn-old-1-2' })
    expect((await response(h, 'cut')).result).toMatchObject({ thread: { id: threadId, turns: [] } })
    expect(h.recv.find(({ msg }) => msg.method === 'thread/reverted')?.msg.params)
      .toMatchObject({ threadId, beforeItemId: 'old-user' })
    expect(h.queries).toHaveLength(0)
    expect((await read(h, 'read-cut')).thread.turns).toHaveLength(1)
    h.bridge.shutdown()

    await reopened.bridge.open({})
    expect((await read(reopened, 'read-reopened')).thread.turns).toHaveLength(1)
    request(reopened, 'revise', 'turn/start', {
      threadId, clientUserMessageId: revised, input: [{ type: 'text', text: '修订后的问题' }],
    })
    expect((await response(reopened, 'revise')).error).toBeUndefined()
    expect(reopened.queries[0]?.options).toMatchObject({ resume: threadId, resumeSessionAt: 'first-reply' })
    expect(reopened.queries[0]?.options?.forkSession).toBeUndefined()
    saved = [...first, msg(revised, 'user', '修订后的问题'), msg('new-reply', 'assistant', '新回复')]
    reopened.queries[0]?.emit({ type: 'result', subtype: 'success', session_id: threadId, user_message_uuids: [revised] })
    const { thread } = await read(reopened, 'read-revised')
    expect(thread.turns.map((turn) => turn.items.at(-1)?.text)).toEqual(['保留的回复', '新回复'])
    expect(options.forkSession).not.toHaveBeenCalled()
  } finally {
    h.bridge.shutdown()
    reopened.bridge.shutdown()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('首条消息未保存就中断时用原进程重发，已保存时换用新会话', async () => {
  let saved: unknown[] = []
  const h = harness({ getSessionMessages: async () => saved })
  const send = async (id: string, threadId: string, text: string, uuid: string) => {
    const { result } = await call(h, id, 'turn/start', { threadId, clientUserMessageId: uuid, input: [{ type: 'text', text }] })
    return (result as { turn: { id: string } }).turn.id
  }
  const interrupt = async (id: string, threadId: string, turnId: string) => {
    request(h, id, 'turn/interrupt', { threadId, turnId })
    h.queries[0]!.emit({ type: 'result', subtype: 'error_during_execution', session_id: threadId })
    await response(h, id)
  }
  const marker = { uuid: 'marker', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }
  const first = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000001'
  const second = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000002'
  try {
    await h.bridge.open({})
    const { result } = await call(h, 'start', 'thread/start', { cwd: '/work' })
    const threadId = (result as { thread: { id: string } }).thread.id
    const firstTurn = await send('send-1', threadId, '首条消息', first)
    await interrupt('stop-1', threadId, firstTurn)
    saved = [marker]
    expect((await call(h, 'revert-1', 'thread/revert', { threadId, beforeTurnId: firstTurn })).result)
      .toMatchObject({ thread: { id: threadId, turns: [] } })
    expect(h.recv.find(({ msg }) => msg.method === 'thread/reverted')?.msg.params)
      .toMatchObject({ threadId, beforeTurnId: firstTurn, beforeItemId: first })
    expect((await call(h, 'read', 'thread/read', { threadId, includeTurns: true })).result).toMatchObject({ thread: { turns: [] } })

    const secondTurn = await send('send-2', threadId, '修改后的消息', second)
    expect(h.queries).toHaveLength(1)
    await interrupt('stop-2', threadId, secondTurn)
    saved = [marker, { uuid: second, message: { role: 'user', content: [{ type: 'text', text: '修改后的消息' }] } }]
    // 后面的轮次已经保存时，不能只从界面移除更早的消息。
    expect((await call(h, 'revert-late', 'thread/revert', { threadId, beforeTurnId: firstTurn })).error?.code).toBe(-32602)
    saved = saved.slice(1)
    expect((await call(h, 'revert-2', 'thread/revert', { threadId, beforeTurnId: secondTurn })).result)
      .toMatchObject({ thread: { id: threadId, turns: [] } })
    expect(h.queries[0]?.closed).toBe(true)
    expect(h.bridge.nativeSessionId(threadId)).not.toBe(threadId)
  } finally {
    h.bridge.shutdown()
  }
})

it('MCP 状态只从运行中的 query 读取，不返回服务配置', async () => {
  const h = harness()
  try {
    await h.bridge.open({})
    request(h, 'start', 'thread/start', { cwd: '/work' })
    const thread = (await response(h, 'start')).result as { thread: { id: string } }
    const threadId = thread.thread.id
    request(h, 'before', 'qingcode/mcp/status', { threadId })
    expect((await response(h, 'before')).result).toEqual({ available: false, servers: [] })
    expect(h.queries).toHaveLength(0)

    request(h, 'send', 'turn/start', { threadId, input: [{ type: 'text', text: '检查 MCP' }] })
    await response(h, 'send')
    const status = vi.fn(async () => [{
      name: 'catalog', status: 'connected' as const,
      tools: [{ name: 'find', description: 'private metadata' }], source: 'project',
    }])
    h.queries[0]!.mcpServerStatus = status
    request(h, 'after', 'qingcode/mcp/status', { threadId })
    expect((await response(h, 'after')).result).toEqual({
      available: true, servers: [{ name: 'catalog', status: 'connected', source: 'project', toolCount: 1, toolNames: ['find'] }],
    })
    expect(status).toHaveBeenCalledOnce()
    expect(h.queries).toHaveLength(1)
  } finally {
    h.bridge.shutdown()
  }
})

interface Harness {
  bridge: ClaudeBridge
  sent: { clientId: number; msg: ServerMessage }[]
  recv: { seq: number; msg: Json }[]
  events: { name: string; payload: Json }[]
  queries: FakeQuery[]
}

it('首轮重发跨重启保留对话 ID，列表去重，后续恢复、分支、重命名和删除只操作新会话', async () => {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'qn-claude-binding-'))
  const threadId = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000001'
  const info = (sessionId: string, summary: string) => ({ sessionId, summary, cwd: '/work', lastModified: 1000 })
  const infos = [info(threadId, '原问题')]
  const message = (uuid: string, role: string, text: string) =>
    ({ uuid, message: { id: uuid, role, content: [{ type: 'text', text }] } })
  const original = [message('old-user', 'user', '原问题'), message('old-reply', 'assistant', '旧回复')]
  const saved = new Map([[threadId, original]])
  const forkSession = vi.fn(async () => ({ sessionId: 'fork' }))
  const renameSession = vi.fn(async () => {})
  const deleteSession = vi.fn(async () => {})
  const options = {
    stateDir, forkSession, renameSession, deleteSession,
    listSessions: async ({ limit, offset = 0 } = {} as { limit?: number; offset?: number }) =>
      infos.slice(offset, limit ? offset + limit : undefined),
    getSessionInfo: async (id: string) => infos.find((row) => row.sessionId === id),
    getSessionMessages: async (id: string) => saved.get(id) ?? [],
  }
  let h = harness(options)
  const reopen = async () => {
    h.bridge.shutdown()
    h = harness(options)
    await h.bridge.open({})
  }
  const read = async (id: string) => (await call(h, id, 'thread/read', { threadId, includeTurns: true })).result
  const list = async (id: string, limit?: number) => (await call(h, id, 'thread/list', { cwd: '/work', limit })).result
  const reset = async (id: string, beforeTurnId: string) => call(h, id, 'thread/revert', { threadId, beforeTurnId })
  try {
    await h.bridge.open({})
    expect(await read('old')).toMatchObject({ thread: { id: threadId, claudeFirstTurnReset: true, turns: [{ id: `turn-${threadId}-0` }] } })
    expect((await reset('cut', `turn-${threadId}-0`)).result).toMatchObject({ thread: { id: threadId, turns: [] } })
    const native = h.bridge.nativeSessionId(threadId)
    expect(native).not.toBe(threadId)
    expect(h.bridge.nativeSessionId(threadId, '/other')).toBe(threadId)
    expect(await list('pending')).toMatchObject({ data: [{ id: threadId, preview: '' }] })
    await reopen()
    expect(await read('empty')).toMatchObject({ thread: { id: threadId, turns: [] } })
    const input = [{ type: 'text', text: '修订' }]
    expect((await call(h, 'send', 'turn/start', { threadId, input })).error).toBeUndefined()
    const query = h.queries[0]!
    expect(query.options?.sessionId).toBe(native)
    expect(query.options?.resume).toBeUndefined()
    const { value } = await (query.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]().next()
    expect(value.session_id).toBe(native)
    expect(h.recv.find(({ msg }) => msg.method === 'turn/started')?.msg.params).toMatchObject({ threadId })
    infos.push(info(native, '修订'))
    saved.set(native, [message(value.uuid, 'user', '修订'), message('new-reply', 'assistant', '新回复')])
    query.emit({ type: 'result', subtype: 'success', session_id: native })
    await until(() => hasNote(h, 'turn/completed'))
    expect(await list('listed', 1)).toMatchObject({ data: [{ id: threadId, preview: '修订' }] })
    await reopen()
    expect(await list('again')).toMatchObject({ data: [{ id: threadId, preview: '修订' }] })
    const fresh = await read('current')
    expect(fresh).toMatchObject({ thread: { id: threadId, turns: [{ id: `turn-${native}-0` }] } })
    expect(JSON.stringify(fresh)).not.toContain('旧回复')
    expect((await reset('stale', `turn-${threadId}-0`)).error?.code).toBe(-32602)
    expect((await call(h, 'fork', 'thread/fork', { threadId, excludeTurns: true })).error).toBeUndefined()
    expect(forkSession).toHaveBeenCalledWith(native, expect.objectContaining({ dir: '/work' }))
    await call(h, 'rename', 'thread/name/set', { threadId, name: '手动标题' })
    expect(renameSession).toHaveBeenCalledWith(native, '手动标题', { dir: '/work' })
    await call(h, 'next', 'turn/start', { threadId, input })
    expect(h.queries[0]?.options?.resume).toBe(native)
    h.queries[0]!.emit({ type: 'result', subtype: 'success', session_id: native })
    await until(() => hasNote(h, 'turn/completed'))
    expect((await reset('cut-again', `turn-${native}-0`)).error).toBeUndefined()
    const latest = h.bridge.nativeSessionId(threadId)
    expect(latest).not.toBe(native)
    infos.push(info(latest, '再次重发'))
    await reopen()
    expect(await list('repeated')).toMatchObject({ data: [{ id: threadId, preview: '再次重发' }] })
    await call(h, 'delete', 'thread/delete', { threadId })
    expect(deleteSession).toHaveBeenCalledExactlyOnceWith(latest, { dir: '/work' })
    await reopen()
    expect(await list('removed')).toMatchObject({ data: [] })
    expect((await call(h, 'missing', 'thread/read', { threadId })).error?.code).toBe(-32602)
    expect(saved.get(threadId)).toBe(original)
  } finally {
    h.bridge.shutdown()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

it('首轮重发无法写入映射时保留原对话，不通知客户端清空历史', async () => {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'qn-claude-binding-'))
  const threadId = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000001'
  const h = harness({
    stateDir,
    getSessionInfo: async () => ({ sessionId: threadId, cwd: '/work', summary: '原问题', lastModified: 1000 }),
    getSessionMessages: async () => [{ uuid: 'u', message: { role: 'user', content: '原问题' } }],
  })
  try {
    await h.bridge.open({})
    const read = async (id: string) => (await call(h, id, 'thread/read', { threadId, includeTurns: true })).result
    const original = await read('original')
    expect(original).toMatchObject({ thread: { turns: [{ id: `turn-${threadId}-0` }] } })
    writeFileSync(path.join(stateDir, 'claude-bindings'), 'blocked')
    const reset = await call(h, 'cut', 'thread/revert', { threadId, beforeTurnId: `turn-${threadId}-0` })
    expect(reset.error?.code).toBe(-32603)
    expect(hasNote(h, 'thread/reverted')).toBe(false)
    expect(h.bridge.nativeSessionId(threadId)).toBe(threadId)
    expect(await read('after')).toMatchObject({ thread: { turns: [{ id: `turn-${threadId}-0` }] } })
  } finally {
    h.bridge.shutdown()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

it('Claude SDK 普通发送前保存快照并绑定用户消息 UUID', async () => {
  const bind = vi.fn(async (_id: string) => {})
  const prepare = vi.fn(async () => ({ bind }))
  const h = harness({ checkpoints: { prepare } })
  try {
    await h.bridge.open({})
    const { result } = await call(h, 'start', 'thread/start', { cwd: '/work' })
    const threadId = (result as { thread: { id: string } }).thread.id
    const uuid = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    await call(h, 'send', 'turn/start', { threadId, clientUserMessageId: uuid, input: [{ type: 'text', text: '你好' }] })
    expect(prepare).toHaveBeenCalledWith({ agent: 'claude', cwd: '/work', threadId })
    expect(bind).toHaveBeenCalledWith(uuid)
  } finally { h.bridge.shutdown() }
})

function harness(options: {
  checkpoints?: AgentHostHub['checkpoints']
  failResolve?: boolean
  version?: string
  loadSdk?: boolean
  accountInfo?: QueryLike['accountInfo']
  listSessions?: ClaudeDeps['listSessions']
  getSessionInfo?: ClaudeDeps['getSessionInfo']
  renameSession?: ClaudeDeps['renameSession']
  deleteSession?: ClaudeDeps['deleteSession']
  getSessionMessages?: ClaudeDeps['getSessionMessages']
  forkSession?: ClaudeDeps['forkSession']
  sessionReader?: ClaudeBridgeOptions['sessionReader']
  stateDir?: string
  idleTimeoutMs?: number
  commands?: unknown[]
  extraDirs?: ProjectExtraDirs
  agentsSkills?: ClaudeAgentsSkills
  lostTurn?: AgentHostHub['lostTurn']
} = {}): Harness {
  const sent: Harness['sent'] = []
  const recv: Harness['recv'] = []
  const events: Harness['events'] = []
  const queries: FakeQuery[] = []
  const hub: AgentHostHub = {
    sendModes: options.stateDir ? new SendModeHistory(options.stateDir, vi.fn()) : undefined,
    send: (clientId, msg) => sent.push({ clientId, msg }),
    broadcastRecv: (seq, msg) => recv.push({ seq, msg }),
    broadcastEvt: (name, payload) => events.push({ name, payload }),
    log: () => {},
    lostTurn: options.lostTurn,
    checkpoints: options.checkpoints,
  }
  const oldSession = { sessionId: 'old-1', summary: '历史对话', cwd: '/work', lastModified: 1_700_000_000_000 }
  const deps: ClaudeDeps = {
    query: (params) => {
      const query = new FakeQuery(params.prompt, params.options)
      query.accountInfo = options.accountInfo
      query.extraCommands = options.commands ?? []
      queries.push(query)
      return query
    },
    listSessions: options.listSessions ?? (async () => [oldSession]),
    getSessionInfo: options.getSessionInfo ?? (async (id) => id === oldSession.sessionId ? oldSession : undefined),
    renameSession: options.renameSession,
    deleteSession: options.deleteSession,
    forkSession: options.forkSession,
    getSessionMessages: options.getSessionMessages ?? (async () => [
      {
        message: { id: 'm1', role: 'user', content: [{ type: 'text', text: '历史问题' }] },
      },
      {
        message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '历史回答' }] },
      },
    ]),
  }
  if (options.loadSdk) mockSdk.query.mockImplementation(deps.query)
  const bridge = new ClaudeBridge(hub, {
    deps: options.loadSdk ? undefined : deps,
    sessionReader: options.sessionReader,
    stateDir: options.stateDir,
    resolve: (claudePath) => {
      if (options.failResolve) {
        throw new AgentHostError('agent_unavailable', `未找到 claude (${claudePath ?? ''})`)
      }
      return { path: 'C:/fake/claude.exe', version: options.version ?? '2.1.331' }
    },
    idleTimeoutMs: options.idleTimeoutMs ?? 60_000,
    extraDirs: options.extraDirs,
    agentsSkills: options.agentsSkills,
  })
  return { bridge, sent, recv, events, queries }
}

it('查询额度与模型不会启动 SDK 会话', async () => {
  const h = harness({})
  try {
    await h.bridge.open({})
    for (const method of ['qingcode/claude/quota/read', 'account/rateLimits/read', 'model/list']) {
      request(h, method, method, { mode: 'detail' })
      await response(h, method)
    }
    expect(h.queries).toHaveLength(0)
  } finally {
    h.bridge.shutdown()
  }
})

it('Claude 存储路径优先使用会话 Hook，重启后仍能定位文件名不同的历史', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'qn-claude-transcript-hook-'))
  const profile = path.join(root, 'profile')
  const project = path.join(profile, 'projects', '-work')
  const transcript = path.join(project, 'native-transcript.jsonl')
  const readMessages = vi.fn(async () => [])
  const sessionReader = () => ({ listSessions: async () => [], getSessionMessages: readMessages,
    getSessionInfo: async (id: string) => ({ sessionId: id, cwd: '/work' }) })
  const h = harness({ stateDir: root, sessionReader })
  const restarted = harness({ stateDir: root, sessionReader })
  try {
    mkdirSync(project, { recursive: true })
    await h.bridge.open({ claudeConfigDir: profile })
    request(h, 'start', 'thread/start', { cwd: '/work' })
    const { thread: { id } } = (await response(h, 'start')).result as { thread: { id: string } }
    const params = { threadId: id, includeTurns: false, qingcodeStoragePathOnly: true }
    request(h, 'unsaved', 'thread/read', params)
    expect((await response(h, 'unsaved')).result).toMatchObject({ thread: { id, path: null } })
    expect(h.queries).toHaveLength(0)

    request(h, 'send', 'turn/start', { threadId: id, input: [{ type: 'text', text: '你好' }] })
    await response(h, 'send')
    const hooks = h.queries[0]!.options!.hooks!
    const start = hooks.SessionStart![0]!.hooks[0]!
    const submit = hooks.UserPromptSubmit![0]!.hooks[0]!
    const event = { session_id: id, cwd: '/work', transcript_path: transcript }
    const hookOptions = { signal: new AbortController().signal }
    const renamed = path.join(project, `${id}.jsonl`)
    writeFileSync(renamed, '')
    writeFileSync(transcript, '')
    await start({ ...event, hook_event_name: 'SessionStart', source: 'startup', agent_id: 'child' }, undefined, hookOptions)
    request(h, 'child', 'thread/read', params)
    expect((await response(h, 'child')).result).toMatchObject({ thread: { path: renamed } })

    await expect(submit({ ...event, hook_event_name: 'UserPromptSubmit', prompt: '你好' }, undefined, hookOptions)).resolves.toEqual({})
    request(h, 'live', 'thread/read', params)
    expect((await response(h, 'live')).result).toMatchObject({ thread: { id, path: transcript, turns: [] } })

    h.bridge.shutdown()
    await restarted.bridge.open({ claudeConfigDir: profile })
    request(restarted, 'remembered', 'thread/read', params)
    expect((await response(restarted, 'remembered')).result).toMatchObject({ thread: { id, path: transcript } })
    expect(restarted.queries).toHaveLength(0)
    expect(readMessages).not.toHaveBeenCalled()
  } finally {
    h.bridge.shutdown()
    restarted.bridge.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

it('previews the last main Claude reply without reading the entire SDK session or crossing a rollback', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'qn-claude-preview-'))
  const sessionId = '00000000-0000-4000-8000-0000000000aa'
  const project = path.join(root, 'projects', '-work')
  const file = path.join(project, sessionId + '.jsonl')
  const messages = vi.fn(async () => [])
  const h = harness({ stateDir: root, listSessions: async () => [{ sessionId, cwd: '/work', summary: 'Test' }], getSessionMessages: messages })
  const reply = { sessionId, type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn',
    content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'Saved answer' }] } }
  const preview = async (id: string, text: string) => {
    writeFileSync(file, text)
    request(h, id, 'qingcode/history/preview', { threadId: sessionId })
    return (await response(h, id)).result
  }
  try {
    mkdirSync(project, { recursive: true })
    await h.bridge.open({ claudeConfigDir: root })
    request(h, 'list', 'thread/list', {})
    await response(h, 'list')
    const text = JSON.stringify(reply)
    expect(await preview('ok', text)).toMatchObject({ data: [{ items: [{ text: 'Saved answer' }] }] })
    expect(await preview('partial', text + '\n{')).toEqual({ data: [] })
    expect(await preview('side', JSON.stringify({ ...reply, isSidechain: true }))).toEqual({ data: [] })
    new ClaudeHistoryCutStore(root).write(sessionId, root, { beforeId: 'later', keepThroughId: 'earlier' })
    expect(await preview('cut', text)).toEqual({ data: [] })
    expect(messages).not.toHaveBeenCalled()
    expect(h.queries).toHaveLength(0)
  } finally {
    h.bridge.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

it('历史文件未变化时复用上一次读到的消息，文件变化后重新整份读取', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'qn-claude-history-cache-'))
  const profile = path.join(root, 'profile')
  const project = path.join(profile, 'projects', '-work')
  const id = '00000000-0000-4000-8000-0000000000aa'
  const transcript = path.join(project, `${id}.jsonl`)
  const messages = vi.fn(async () => [
    { message: { id: 'm1', role: 'user', content: [{ type: 'text', text: '历史问题' }] } },
    { message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '历史回答' }] } },
  ])
  const sessionReader = () => ({
    listSessions: async () => [{ sessionId: id, cwd: '/work' }],
    getSessionInfo: async (sessionId: string) => ({ sessionId, cwd: '/work' }),
    getSessionMessages: messages,
  })
  const h = harness({ stateDir: root, sessionReader })
  const read = async (requestId: string) => {
    request(h, requestId, 'thread/read', { threadId: id, includeTurns: true })
    return response(h, requestId)
  }
  try {
    mkdirSync(project, { recursive: true })
    writeFileSync(transcript, '{"a":1}\n')
    await h.bridge.open({ claudeConfigDir: profile })
    expect((await read('first')).result).toMatchObject({ thread: { turns: [{ status: 'completed' }] } })
    expect(messages).toHaveBeenCalledTimes(1)
    expect((await read('again')).result).toMatchObject({ thread: { turns: [{ status: 'completed' }] } })
    expect(messages).toHaveBeenCalledTimes(1)
    writeFileSync(transcript, '{"a":1}\n{"b":2}\n')
    await read('changed')
    expect(messages).toHaveBeenCalledTimes(2)
  } finally {
    h.bridge.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

it('Claude 历史只匹配当前配置的普通会话文件，重复文件和临时对话没有可用路径', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'qn-claude-transcript-lookup-'))
  const profile = path.join(root, 'current')
  const alternative = path.join(root, 'other')
  const id = '00000000-0000-4000-8000-000000000123'
  const info = vi.fn(async (sessionId: string) => sessionId === id ? { sessionId, cwd: '/worktree' } : undefined)
  const messages = vi.fn(async () => [])
  const sessionReader = () => ({ listSessions: async () => [], getSessionInfo: info, getSessionMessages: messages })
  const h = harness({ sessionReader })
  const readPath = async (requestId: string, threadId = id) => {
    request(h, requestId, 'thread/read', { threadId, includeTurns: false, qingcodeStoragePathOnly: true })
    return response(h, requestId)
  }
  const file = (directory: string, project: string, sessionId = id) => {
    const bucket = path.join(directory, 'projects', project)
    mkdirSync(bucket, { recursive: true })
    return path.join(bucket, `${sessionId}.jsonl`)
  }
  try {
    const outside = file(alternative, '-outside')
    writeFileSync(outside, '')
    await h.bridge.open({ claudeConfigDir: profile })
    expect((await readPath('outside')).result).toMatchObject({ thread: { path: null } })
    const saved = file(profile, `${'x'.repeat(200)}-hash`)
    writeFileSync(saved, '')
    expect((await readPath('found')).result).toMatchObject({ thread: { path: saved } })

    const second = file(profile, '-moved-worktree')
    if (process.platform !== 'win32') {
      symlinkSync(outside, second)
      expect((await readPath('symlink')).result).toMatchObject({ thread: { path: saved } })
      rmSync(second)
    }
    writeFileSync(second, '')
    expect((await readPath('duplicate')).result).toMatchObject({ thread: { path: null } })
    expect((await readPath('invalid', '../not-a-session')).error).toMatchObject({ code: -32602 })
    expect(info).toHaveBeenCalledExactlyOnceWith(id)

    request(h, 'temporary', 'thread/start', { cwd: '/work', ephemeral: true })
    const { thread: { id: ephemeralId } } = (await response(h, 'temporary')).result as { thread: { id: string } }
    writeFileSync(file(profile, '-work', ephemeralId), '')
    expect((await readPath('temporary-path', ephemeralId)).result).toMatchObject({ thread: { ephemeral: true, path: null } })
    expect(h.queries).toHaveLength(0)
    expect(messages).not.toHaveBeenCalled()
  } finally {
    h.bridge.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

function request(h: Harness, id: string, method: string, params?: Json): void {
  h.bridge.handleClientMessage(1, { id, method, ...(params ? { params } : {}) })
}

async function call(h: Harness, id: string, method: string, params: Json) {
  request(h, id, method, params)
  return (await response(h, id)) as { result?: unknown; error?: { code: number; message: string } }
}

async function response(h: Harness, id: string, timeoutMs = 3000): Promise<Json> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const found = h.sent.find((entry) => {
      const frame = entry.msg as Json
      const inner = frame.msg as Json | undefined
      return frame.t === 'codex.recv' && inner?.id === id
    })
    if (found) return ((found.msg as Json).msg ?? {}) as Json
    await sleep(10)
  }
  throw new Error(`等待响应 ${id} 超时；sent=${JSON.stringify(h.sent)}`)
}

async function until(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await sleep(10)
  }
  throw new Error('等待条件超时')
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function hasNote(h: Harness, method: string): boolean {
  return h.recv.some((entry) => entry.msg.method === method)
}

function note(h: Harness, method: string): Json {
  const found = h.recv.find((entry) => entry.msg.method === method)
  if (!found) throw new Error(`没有 ${method} 通知`)
  return found.msg
}

describe('ClaudeBridge 端到端（假 query 工厂）', () => {
  it.each([
    { name: '未设置 API key', apiKey: undefined },
    { name: '已设置 API key', apiKey: 'test-only-key' },
  ])('$name 时由目标机官方 CLI 处理认证并接收对话输入', async ({ apiKey }) => {
    const accountInfo = vi.fn<NonNullable<QueryLike['accountInfo']>>()
      .mockResolvedValue({ apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'claude.ai' })
    const h = harness({ accountInfo, loadSdk: true })
    vi.stubEnv('ANTHROPIC_API_KEY', apiKey)
    try {
      await h.bridge.open()
      expect(h.queries).toHaveLength(0)

      request(h, 'thread', 'thread/start', { cwd: '/work' })
      const threadId = (((await response(h, 'thread')).result as Json).thread as Json).id
      const input = [{ type: 'text', text: '测试输入' }]
      request(h, 'start', 'turn/start', { threadId, input })
      expect((await response(h, 'start')).result).toHaveProperty('turn')
      expect(h.queries).toHaveLength(1)
      const query = h.queries[0]!
      expect(query.options?.pathToClaudeCodeExecutable).toBe('C:/fake/claude.exe')
      expect(query.options?.env?.ANTHROPIC_API_KEY).toBe(apiKey)
      expect(accountInfo).not.toHaveBeenCalled()
      expect(await (query.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]().next())
        .toMatchObject({ done: false, value: { message: { content: input } } })
    } finally {
      h.bridge.shutdown()
      vi.unstubAllEnvs()
    }
  })

  it('只在成功结果之后转发一条属于同一会话的提示词建议', async () => {
    const h = harness()
    const threadId = 'old-1'
    const input = [{ type: 'text', text: '开始检查' }]
    const suggestion = { type: 'prompt_suggestion', suggestion: '继续跑测试', session_id: threadId }
    try {
      await h.bridge.open({})
      request(h, 'send', 'turn/start', { threadId, input })
      const { turn: { id: turnId } } = (await response(h, 'send')).result as { turn: { id: string } }
      const query = h.queries[0]!
      expect(query.options?.promptSuggestions).toBe(true)
      query.emit(suggestion)
      query.emit({ type: 'result', subtype: 'success' })
      query.emit({ ...suggestion, session_id: 'another-thread' })
      query.emit({ ...suggestion, suggestion: '  ' })
      query.emit(suggestion)
      query.emit(suggestion)
      await until(() => hasNote(h, PROMPT_SUGGESTION_METHOD))

      request(h, 'next', 'turn/start', { threadId, input })
      await response(h, 'next')
      query.emit(suggestion)
      query.emit({ type: 'result', subtype: 'error_during_execution' })
      query.emit(suggestion)
      await until(() => h.bridge.status().activeTurns === 0)

      const done = h.recv.find(({ msg }) => msg.method === 'turn/completed')!
      const suggestions = h.recv.filter(({ msg }) => msg.method === PROMPT_SUGGESTION_METHOD)
      expect(suggestions).toHaveLength(1)
      expect(suggestions[0]!.seq).toBeGreaterThan(done.seq)
      expect(suggestions[0]!.msg.params).toEqual({ threadId, turnId, suggestion: suggestion.suggestion })
    } finally {
      h.bridge.shutdown()
    }
  })

  it('后来打开对话的客户端能从最新历史轮次拿到建议，新一轮开始时旧建议失效', async () => {
    const transcript: { uuid?: string; message: unknown }[] = []
    const h = harness({ getSessionMessages: async () => transcript })
    const threadId = 'old-1'
    const input = [{ type: 'text', text: '开始检查' }]
    try {
      await h.bridge.open({})
      request(h, 'send', 'turn/start', { threadId, input })
      const { turn: { id: turnId } } = (await response(h, 'send')).result as { turn: { id: string } }
      const query = h.queries[0]!
      const { value } = await (query.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]().next()
      transcript.push({ uuid: value.uuid, message: value.message })
      const reply = { id: 'msg-1', role: 'assistant', content: [{ type: 'text', text: '已检查' }] }
      transcript.push({ uuid: 'reply-uuid', message: reply })
      query.emit({ type: 'assistant', uuid: 'reply-uuid', message: reply })
      query.emit({ type: 'result', subtype: 'success' })
      await until(() => hasNote(h, 'turn/completed'))

      request(h, 'before', 'thread/read', { threadId })
      expect((await response(h, 'before')).result).toMatchObject({ thread: { turns: [
        { id: `turn-${threadId}-0`, promptSuggestionTurnId: turnId },
      ] } })
      request(h, 'metadata', 'thread/resume', { threadId, excludeTurns: true })
      await response(h, 'metadata')

      query.emit({ type: 'prompt_suggestion', suggestion: '继续跑测试', session_id: threadId })
      await until(() => hasNote(h, PROMPT_SUGGESTION_METHOD))
      request(h, 'page', 'thread/turns/list', { threadId, itemsView: 'full' })
      expect((await response(h, 'page')).result).toMatchObject({ data: [
        { id: `turn-${threadId}-0`, promptSuggestionTurnId: turnId, promptSuggestion: '继续跑测试' },
      ] })

      transcript.push({ uuid: 'external-user', message: { role: 'user', content: '另一个客户端的新消息' } })
      request(h, 'newer', 'thread/read', { threadId })
      expect(JSON.stringify((await response(h, 'newer')).result)).not.toContain('promptSuggestion')

      request(h, 'next', 'turn/start', { threadId, input })
      await response(h, 'next')
      request(h, 'active', 'thread/turns/list', { threadId, itemsView: 'full' })
      expect(JSON.stringify((await response(h, 'active')).result)).not.toContain('继续跑测试')
    } finally {
      h.bridge.shutdown()
    }
  })

  it('归档记在目标机状态目录：列表排除、archived=true 只列归档、重启后保留并广播通知', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'qn-claude-archive-'))
    const sessionInfos = [
      { sessionId: 'keep', summary: '保留', cwd: '/work', lastModified: 2 },
      { sessionId: 'gone', summary: '归档', cwd: '/work', lastModified: 1 },
    ]
    const options = { stateDir, listSessions: async () => sessionInfos }
    const h = harness(options)
    const restarted = harness(options)
    const ids = (msg: { result?: unknown }) => ((msg.result as Json).data as Json[]).map((thread) => thread.id)
    try {
      await h.bridge.open({})
      request(h, 'archive', 'thread/archive', { threadId: 'gone' })
      expect((await response(h, 'archive')).result).toEqual({})
      expect(note(h, 'thread/archived')).toMatchObject({ params: { threadId: 'gone' } })
      request(h, 'list', 'thread/list', { cwd: '/work' })
      expect(ids(await response(h, 'list'))).toEqual(['keep'])
      request(h, 'archived', 'thread/list', { cwd: '/work', archived: true })
      expect(ids(await response(h, 'archived'))).toEqual(['gone'])

      // 另一个客户端（手机经电脑网关）连到重启后的 daemon，看到同一份归档。
      await restarted.bridge.open({})
      request(restarted, 'list-2', 'thread/list', { cwd: '/work' })
      expect(ids(await response(restarted, 'list-2'))).toEqual(['keep'])
      request(restarted, 'restore', 'thread/unarchive', { threadId: 'gone' })
      await response(restarted, 'restore')
      expect(note(restarted, 'thread/unarchived')).toMatchObject({ params: { threadId: 'gone' } })
      request(restarted, 'list-3', 'thread/list', { cwd: '/work' })
      expect(ids(await response(restarted, 'list-3'))).toEqual(['keep', 'gone'])
    } finally {
      h.bridge.shutdown()
      restarted.bridge.shutdown()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('跳过旧版模型名缓存，真实模型表重新落盘后可在重启时读取', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'qn-claude-models-'))
    const h = harness({ stateDir })
    const restarted = harness({ stateDir })
    const models = (msg: { result?: unknown }) => (msg.result as Json).data as Json[]
    try {
      const cacheDir = path.join(stateDir, 'model-list')
      mkdirSync(cacheDir)
      writeFileSync(path.join(cacheDir, 'claude.json'), JSON.stringify({
        '': { data: [{ id: 'sonnet', model: 'sonnet', displayName: 'claude-sonnet-test (Sonnet)' }], nextCursor: null },
      }))
      await h.bridge.open({})
      request(h, 'before', 'model/list')
      expect(models(await response(h, 'before'))[0]).toMatchObject({ model: 'default', displayName: '账号默认' })
      expect(h.queries).toHaveLength(0)

      request(h, 'turn', 'turn/start', { threadId: 'old-1', input: [{ type: 'text', text: '开始', text_elements: [] }] })
      await response(h, 'turn')
      Object.assign(h.queries[0]!, { supportedModels: async () => [{
        value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-test',
      }] })
      request(h, 'live', 'model/list')
      const live = models(await response(h, 'live'))
      expect(live).toMatchObject([{ id: 'sonnet', model: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-test' }])

      await restarted.bridge.open({})
      request(restarted, 'cached', 'model/list')
      expect(models(await response(restarted, 'cached'))).toEqual(live)
      expect(restarted.queries).toHaveLength(0)
    } finally {
      h.bridge.shutdown()
      restarted.bridge.shutdown()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it.each([true, false])('以 SDK 回显确认引导归属并保留下一轮（实时回显=%s）', async (earlyReplay) => {
    const transcript: { uuid: string; message: unknown }[] = []
    const stateDir = mkdtempSync(path.join(tmpdir(), 'qn-claude-steering-'))
    const options = { stateDir, getSessionMessages: async () => transcript }
    const h = harness(options)
    const restarted = harness(options)
    const threadId = 'old-1'
    const first = '00000000-0000-4000-8000-000000000001'
    const same = '00000000-0000-4000-8000-000000000002'
    const next = '00000000-0000-4000-8000-000000000003'
    const input = (text: string) => [{ type: 'text', text, text_elements: [] }]
    const notifications = (method: string) => h.recv.filter(({ msg }) => msg.method === method).map(({ msg }) => msg.params as Json)
    try {
      await h.bridge.open({})
      request(h, 'start-steer-test', 'turn/start', { threadId, input: input('开始'), clientUserMessageId: first, qingcodeInsert: true })
      const turnId = ((await response(h, 'start-steer-test')).result as { turn: { id: string } }).turn.id
      const query = h.queries[0]!
      expect(query.options?.extraArgs).toMatchObject({ 'replay-user-messages': null })
      const prompt = (query.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]()
      transcript.push({ uuid: first, message: (await prompt.next()).value.message })

      request(h, 'stale-steer', 'turn/steer', { threadId, expectedTurnId: 'old-turn', input: input('已过期') })
      expect((await response(h, 'stale-steer')).error).toMatchObject({ code: -32602 })

      for (const [id, text] of [[same, '/project-check 补充到当前轮'], [next, '补充到下一轮']] as const) {
        request(h, id, 'turn/steer', { threadId, expectedTurnId: turnId, input: input(text), clientUserMessageId: id })
        expect((await response(h, id)).result).toEqual({ turnId })
        const { value } = await prompt.next()
        expect(value).toMatchObject({ priority: 'next', origin: { kind: 'human' }, uuid: id,
          message: { content: [{ type: 'text', text }] },
        })
        transcript.push({ uuid: id, message: value.message })
      }
      expect(notifications('item/completed')).toEqual([])

      if (earlyReplay) {
        const echo = { type: 'user', uuid: same, isReplay: true, parent_tool_use_id: null }
        query.emit({ ...echo, uuid: first })
        query.emit({ ...echo, isReplay: false })
        query.emit({ ...echo, parent_tool_use_id: 'subagent' })
        request(h, 'still-pending', 'thread/read', { threadId })
        await response(h, 'still-pending')
        expect(notifications('item/completed')).toEqual([])

        query.emit(echo)
        query.emit(echo)
        await until(() => notifications('item/completed').length === 1)
        expect(notifications('item/completed')).toMatchObject([
          { turnId, item: { id: same, steering: 'currentTurn' } },
        ])
        expect(notifications('turn/completed')).toEqual([])
        expect(h.bridge.activeTurns).toBe(1)
      }

      query.emit({ type: 'result', subtype: 'success', user_message_uuids: [first, same], queued_turn_count: 1 })
      await until(() => notifications('turn/started').length === 2)
      const nextTurn = (notifications('turn/started')[1]!.turn as Json).id
      expect(nextTurn).not.toBe(turnId)
      expect(h.bridge.activeTurns).toBe(1)
      expect(notifications('item/completed')).toMatchObject([
        { turnId, item: { id: same, steering: 'currentTurn' } },
      ])

      query.emit({ type: 'result', subtype: 'success', user_message_uuid: next, queued_turn_count: 0 })
      await until(() => notifications('turn/completed').length === 2)
      expect(notifications('item/completed')).toMatchObject([
        { turnId, item: { id: same, steering: 'currentTurn' } },
        { turnId: nextTurn, item: { id: next, steering: 'nextTurn' } },
      ])
      expect(h.bridge.activeTurns).toBe(0)

      await restarted.bridge.open({})
      request(restarted, 'steer-history', 'thread/read', { threadId })
      expect((await response(restarted, 'steer-history')).result).toMatchObject({ thread: { turns: [
        { items: [{ id: first, sendMode: 'insert' }, { id: same, steering: 'currentTurn' }] },
        { items: [{ id: next, steering: 'nextTurn' }] },
      ] } })
    } finally {
      h.bridge.shutdown()
      restarted.bridge.shutdown()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it.each([0, 1])('下一轮的引导回显先于回复时立即确认（queued_turn_count=%i）', async (queuedTurnCount) => {
    const h = harness()
    const steer = '00000000-0000-4000-8000-000000000002'
    try {
      const { threadId, turnId, first, query, notes } = await startedTurn(h)
      request(h, 'steer-next', 'turn/steer', {
        threadId, expectedTurnId: turnId, input: [{ type: 'text', text: '只读检查' }], clientUserMessageId: steer,
      })
      expect((await response(h, 'steer-next')).result).toEqual({ turnId })
      query.emit({ type: 'result', subtype: 'success', user_message_uuid: first, queued_turn_count: queuedTurnCount })
      await until(() => notes('turn/completed').length === 1)
      expect(notes('item/completed')).toEqual([])

      const echo = {
        type: 'user', uuid: steer, session_id: threadId, isReplay: true, parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'text', text: '只读检查' }] },
      }
      query.emit(echo)
      query.emit(echo)
      query.emit({ type: 'assistant', message: { id: 'read-only-reply', content: [{ type: 'text', text: '只做只读查询' }] } })
      await until(() => notes('item/completed').some((params) => (params.item as Json).type === 'agentMessage'))

      expect(notes('turn/started')).toHaveLength(2)
      const nextTurnId = (notes('turn/started')[1]!.turn as Json).id
      expect(notes('item/completed')).toMatchObject([
        { turnId: nextTurnId, item: { id: steer, clientId: steer, steering: 'nextTurn' } },
        { turnId: nextTurnId, item: { type: 'agentMessage', text: '只做只读查询' } },
      ])
      expect(notes('turn/completed')).toHaveLength(1)

      query.emit({ type: 'result', subtype: 'success', user_message_uuids: [steer], queued_turn_count: 0 })
      await until(() => notes('turn/completed').length === 2)
      expect(notes('item/completed').filter((params) => (params.item as Json).id === steer)).toHaveLength(1)
      expect(h.bridge.activeTurns).toBe(0)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('按历史轮次或实时轮次找到 Claude 消息边界，并打开独立的会话', async () => {
    const threadId = 'old-1'
    const message = (uuid: string, role: string, text: string) => ({
      uuid, message: { role, content: [{ type: 'text', text }] },
    })
    const firstTurn = [message('first', 'user', '前一轮'), message('first-reply', 'assistant', '前一轮回答')]
    const transcript = [...firstTurn]
    const forkSession = vi.fn(async () => ({ sessionId: 'branch' }))
    const h = harness({
      forkSession,
      getSessionMessages: async (id) => id === threadId ? transcript : firstTurn,
    })
    try {
      await h.bridge.open({})
      request(h, 'send', 'turn/start', { threadId, input: [{ type: 'text', text: '下一轮' }] })
      const started = await response(h, 'send')
      const { id: liveTurnId } = (started.result as { turn: { id: string } }).turn
      const query = h.queries[0]!
      const prompt = await (query.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]().next()
      const uuid = prompt.value.uuid as string
      transcript.push(message(uuid, 'user', '下一轮'), message('live-reply', 'assistant', '这一轮回答'))
      request(h, 'fork-history', 'thread/turns/list', { threadId, sortDirection: 'desc', itemsView: 'notLoaded' })
      expect((await response(h, 'fork-history')).result).toMatchObject({ data: [
        { id: liveTurnId, status: 'inProgress', items: [] }, { id: 'turn-old-1-0', status: 'completed', items: [] },
      ] })
      request(h, 'past-fork', 'thread/fork', { threadId, lastTurnId: 'turn-old-1-0' })
      expect(await response(h, 'past-fork')).toMatchObject({
        result: { thread: { id: 'branch', turns: [{ items: [expect.anything(), { text: '前一轮回答' }] }] } },
      })
      expect(forkSession).toHaveBeenLastCalledWith(threadId, { dir: '/work', upToMessageId: 'first-reply' })
      request(h, 'running-fork', 'thread/fork', { threadId, lastTurnId: liveTurnId })
      expect(await response(h, 'running-fork')).toMatchObject({ error: { code: -32602 } })
      request(h, 'saved-fork', 'thread/fork', { threadId, excludeTurns: true })
      expect(await response(h, 'saved-fork')).toMatchObject({ result: { thread: { id: 'branch', turns: [] } } })
      expect(forkSession).toHaveBeenLastCalledWith(threadId, { dir: '/work', upToMessageId: undefined })
      expect(h.bridge.activeTurns).toBe(1)
      query.emit({ type: 'result', subtype: 'success' })
      await until(() => hasNote(h, 'turn/completed'))
      request(h, 'live-fork', 'thread/fork', { threadId, lastTurnId: liveTurnId, excludeTurns: true })
      expect(await response(h, 'live-fork')).toMatchObject({ result: { thread: { id: 'branch', ephemeral: false, turns: [] } } })
      expect(forkSession).toHaveBeenLastCalledWith(threadId, { dir: '/work', upToMessageId: 'live-reply' })
      expect(h.queries).toHaveLength(1)
      request(h, 'branch-send', 'turn/start', { threadId: 'branch', input: [{ type: 'text', text: '侧聊追问' }] })
      expect(await response(h, 'branch-send')).toHaveProperty('result')
      expect(h.queries[1]?.options).toMatchObject({ resume: 'branch', persistSession: true })
      expect(h.queries[1]?.options?.forkSession).toBeUndefined()
    } finally {
      h.bridge.shutdown()
    }
  })

  it('空闲时转发后台任务结果，历史回放复用同一通知且不多切一轮', async () => {
    const userMessage = { type: 'user', uuid: 'prompt', message: { role: 'user', content: '开始检查' } }
    const transcript: Json[] = [userMessage]
    const h = harness({ getSessionMessages: async () => transcript })
    const threadId = 'old-1'
    try {
      await h.bridge.open({})
      request(h, 'send', 'turn/start', { threadId, input: [{ type: 'text', text: '开始检查' }] })
      await response(h, 'send')
      const query = h.queries[0]!
      query.emit({ type: 'result', subtype: 'success' })
      await until(() => hasNote(h, 'turn/completed'))

      for (const index of [0, 1]) {
        query.emit({
          type: 'system', subtype: 'task_notification', uuid: `event-${index}`, task_id: 'task1',
          status: 'completed', summary: '后台检查', ...(index === 0 ? { run_id: 'run-0' } : {}),
        })
      }
      for (const index of [0, 1]) {
        const summary = '后台检查'
        const result = `**结果 ${index + 1}**`
        const content = [
          '<task-notification>', '<task-id>task1</task-id>', '<tool-use-id>tool1</tool-use-id>',
          '<output-file>C:\\Temp\\task1.output</output-file>', '<status>completed</status>',
          `<summary>${summary}</summary>`, '<note>可继续运行</note>', `<result>${result}</result>`, '</task-notification>',
        ].join('\n')
        const delivery = {
          type: 'user', uuid: `delivery-${index}`, message: { role: 'user', content: [{ type: 'text', text: content }] },
          ...(index === 0 ? { origin: { kind: 'task-notification', runId: 'run-0' } } : {}),
        }
        query.emit(delivery)
        transcript.push(delivery)
      }
      await until(() => h.recv.filter(({ msg }) => msg.method === 'item/completed').length === 4)
      const updates = h.recv.filter(({ msg }) => msg.method === 'item/completed')
        .map(({ msg }) => (msg.params as Json).item as Json)
      expect(updates[0]?.id).toBe(updates[2]?.id)
      expect(updates[1]?.id).toBe(updates[3]?.id)
      expect(updates[2]?.id).not.toBe(updates[3]?.id)
      expect(updates[2]).toMatchObject({ type: 'backgroundTaskNotification', taskId: 'task1', runId: 'run-0', status: 'completed', result: '**结果 1**' })
      expect(updates[3]).toMatchObject({ type: 'backgroundTaskNotification', taskId: 'task1', status: 'completed', result: '**结果 2**' })
      expect(h.recv.filter(({ msg }) => msg.method === 'turn/started')).toHaveLength(1)

      request(h, 'read', 'thread/read', { threadId })
      expect((await response(h, 'read')).result).toMatchObject({
        thread: { status: { type: 'idle' }, turns: [{ items: [
          { type: 'userMessage', id: 'prompt' }, updates[2], updates[3],
        ] }] },
      })
    } finally {
      h.bridge.shutdown()
    }
  })

  it('SDK 输入、实时回显和历史复用同一条带图消息的 UUID', async () => {
    const transcript: { uuid?: string; message: unknown }[] = []
    const h = harness({ getSessionMessages: async () => transcript })
    const threadId = 'old-1'
    const clientUserMessageId = '00000000-0000-4000-8000-000000000001'
    const input = [
      { type: 'image', url: 'data:image/png;base64,QUJD' },
      { type: 'text', text: '看图', text_elements: [] },
    ]
    try {
      await h.bridge.open({})
      request(h, 'send', 'turn/start', { threadId, input, clientUserMessageId })
      const echo = { type: 'userMessage', id: clientUserMessageId, clientId: clientUserMessageId }
      expect((await response(h, 'send')).result).toMatchObject({ turn: { items: [echo] } })
      expect(note(h, 'turn/started').params).toMatchObject({ turn: { items: [echo] } })
      const prompt = h.queries[0]!.prompt as AsyncIterable<SDKUserMessage>
      const { value } = await prompt[Symbol.asyncIterator]().next()
      expect(value.uuid).toBe(clientUserMessageId)
      transcript.push({ uuid: value.uuid, message: value.message })
      request(h, 'read', 'thread/read', { threadId })
      expect((await response(h, 'read')).result).toMatchObject({
        thread: { turns: [
          { status: 'inProgress', items: [{ type: 'userMessage', id: clientUserMessageId, content: input }] },
        ] },
      })
      // 回复写进 SDK 历史后重新读取，仍只出现一次，且沿用实时事件的条目 ID。
      const reply = { id: 'msg-1', role: 'assistant', content: [{ type: 'text', text: '看到了' }] }
      h.queries[0]!.emit({ type: 'assistant', uuid: 'reply-uuid', message: reply })
      transcript.push({ uuid: 'reply-uuid', message: reply })
      await until(() => hasNote(h, 'item/completed'))
      const live = (note(h, 'item/completed').params as { item: { id: string } }).item
      request(h, 'reread', 'thread/read', { threadId })
      const turns = ((await response(h, 'reread')).result as { thread: { turns: { items: unknown[] }[] } }).thread.turns
      expect(turns).toHaveLength(1)
      expect(turns[0]!.items).toMatchObject([echo, { type: 'agentMessage', id: live.id, text: '看到了' }])
    } finally {
      h.bridge.shutdown()
    }
  })

  it('进程意外退出后，历史里没跑完的那一轮显示为中断', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'qn-claude-lost-'))
    const transcript: { uuid?: string; message: unknown }[] = [
      { uuid: 'old-user', message: { role: 'user', content: '之前的问题' } },
      { uuid: 'old-reply', message: { id: 'old', role: 'assistant', content: [{ type: 'text', text: '之前的回答' }] } },
    ]
    const threadId = 'old-1'
    const getSessionMessages = async () => transcript
    const before = harness({ getSessionMessages })
    const unfinished = new UnfinishedTurns(dir, () => undefined)
    try {
      await before.bridge.open({})
      const clientUserMessageId = '00000000-0000-4000-8000-000000000009'
      request(before, 'send', 'turn/start', { threadId, input: [{ type: 'text', text: '跑测试' }], clientUserMessageId })
      await response(before, 'send')
      transcript.push({ uuid: clientUserMessageId, message: { role: 'user', content: '跑测试' } })
      const reply = { id: 'msg-lost', role: 'assistant', content: [{ type: 'text', text: '开始' }] }
      before.queries[0]!.emit({ type: 'assistant', uuid: 'lost-reply', message: reply })
      transcript.push({ uuid: 'lost-reply', message: reply })
      await until(() => hasNote(before, 'item/completed'))
      for (const { msg } of before.recv) unfinished.observe('claude', msg)
    } finally {
      before.bridge.shutdown()
    }

    unfinished.lose()
    const after = harness({ getSessionMessages, lostTurn: (id) => unfinished.lost('claude', id) })
    try {
      await after.bridge.open({})
      request(after, 'read', 'thread/read', { threadId })
      expect((await response(after, 'read')).result).toMatchObject({ thread: { turns: [
        { status: 'completed', error: null },
        { status: 'interrupted', error: { message: UNFINISHED_TURN_MESSAGE } },
      ] } })
    } finally {
      after.bridge.shutdown()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('压缩走 SDK 原生命令，收到压缩边界才报告成功', async () => {
    const supported = vi.spyOn(FakeQuery.prototype, 'supportedCommands').mockResolvedValue([{ name: 'compact' }])
    const h = harness()
    try {
      await h.bridge.open({})
      const threadId = 'old-1'
      request(h, 'compact', 'thread/compact/start', { threadId })
      expect((await response(h, 'compact')).result).toEqual({})
      const query = h.queries[0]!
      expect(query.options?.resume).toBe(threadId)
      const input = (query.prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]()
      expect((await input.next()).value).toMatchObject({ message: { content: [{ type: 'text', text: '/compact' }] } })
      expect(note(h, 'turn/started').params).toMatchObject({ threadId, turn: { items: [] } })
      request(h, 'repeat', 'thread/compact/start', { threadId })
      expect((await response(h, 'repeat')).error).toMatchObject({ code: -32602 })
      query.emit({ type: 'system', subtype: 'status', status: 'compacting' })
      query.emit({ type: 'system', subtype: 'compact_boundary' })
      query.emit({ type: 'result', subtype: 'success', result: 'Compacted' })
      await until(() => hasNote(h, 'turn/completed'))
      expect(note(h, 'turn/completed').params).toMatchObject({
        threadId, turn: { status: 'completed', items: [{ type: 'contextCompaction', status: 'completed' }] },
      })

      h.recv.length = 0
      request(h, 'too-short', 'thread/compact/start', { threadId, instructions: ' 保留测试结论 ' })
      expect((await response(h, 'too-short')).result).toEqual({})
      expect((await input.next()).value).toMatchObject({ message: { content: [{ type: 'text', text: '/compact 保留测试结论' }] } })
      query.emit({ type: 'result', subtype: 'success', result: 'Not enough messages' })
      await until(() => hasNote(h, 'turn/completed'))
      expect(note(h, 'turn/completed').params).toMatchObject({ turn: { status: 'failed' } })
      request(h, 'too-long', 'thread/compact/start', { threadId, instructions: 'x'.repeat(COMPACT_INSTRUCTIONS_LIMIT + 1) })
      expect((await response(h, 'too-long')).error).toMatchObject({ code: -32602 })
      request(h, 'read', 'thread/read', { threadId, includeTurns: false })
      expect((await response(h, 'read')).result).toMatchObject({ thread: { compactInstructions: true } })
    } finally {
      h.bridge.shutdown()
      supported.mockRestore()
    }
  })

  it('SDK 的拒答换模型和提醒显示为会话提示，info 级不显示', async () => {
    const h = harness()
    try {
      const { threadId, query } = await startedTurn(h)
      query.emit({ type: 'system', subtype: 'informational', level: 'info', content: '细节', uuid: 'n0' })
      query.emit({ type: 'system', subtype: 'informational', level: 'warning', content: 'Hook 阻止了提交', uuid: 'n1' })
      query.emit({ type: 'system', subtype: 'model_refusal_fallback', content: '已改用备用模型', uuid: 'n2' })
      const notices = () => h.recv.filter(({ msg }) => msg.method === PI_SESSION_NOTICE_METHOD).map(({ msg }) => msg.params)
      await until(() => notices().length === 2)
      expect(notices()).toEqual([
        { threadId, itemId: 'claude-notice-n1', text: 'Hook 阻止了提交', tone: 'warning' },
        { threadId, itemId: 'claude-notice-n2', text: '已改用备用模型', tone: 'warning' },
      ])
    } finally {
      h.bridge.shutdown()
    }
  })

  it('不转发会换掉会话 ID 的清空命令', async () => {
    const h = harness()
    try {
      await h.bridge.open({})
      for (const text of ['/reset', '/clear 新话题']) {
        request(h, text, 'turn/start', { threadId: 'old-1', input: [{ type: 'text', text }] })
        expect((await response(h, text)).error).toMatchObject({ code: -32602, message: '请新建对话来清空上下文，原对话会保留' })
      }
      expect(h.queries).toHaveLength(0)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('自定义配置目录还没有会话时扫描目录列出技能', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'qn-claude-skills-'))
    const config = path.join(root, 'config')
    const cwd = path.join(root, 'work')
    mkdirSync(path.join(config, 'skills', 'ship'), { recursive: true })
    writeFileSync(path.join(config, 'skills', 'ship', 'SKILL.md'), '---\nname: ship\ndescription: 发布\n---\n')
    const h = harness()
    try {
      await h.bridge.open({ claudeConfigDir: config })
      request(h, 'skills', 'skills/list', { cwds: [cwd] })
      expect((await response(h, 'skills')).result).toMatchObject({ data: [{ cwd, skills: [{ name: 'ship', scope: 'user' }] }] })
      expect(h.queries).toHaveLength(0)
    } finally {
      h.bridge.shutdown()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('首轮进行中向 SDK 查询上下文窗口，占用环不必等到本轮结束', async () => {
    const probe = vi.fn(async () => ({ totalTokens: 1200, maxTokens: 180_000, rawMaxTokens: 200_000 }))
    Object.assign(FakeQuery.prototype, { getContextUsage: probe })
    const h = harness()
    try {
      await h.bridge.open({})
      request(h, 'turn', 'turn/start', { threadId: 'old-1', input: [{ type: 'text', text: '你好' }] })
      await response(h, 'turn')
      const query = h.queries[0]!
      query.emit({ type: 'assistant', message: { id: 'a1', role: 'assistant', content: [], usage: { input_tokens: 1000, output_tokens: 200 } } })
      const usages = () => h.recv.filter((entry) => entry.msg.method === 'thread/tokenUsage/updated')
        .map((entry) => (entry.msg.params as Json).tokenUsage as Json)
      await until(() => usages().some((usage) => usage.modelContextWindow === 200_000))
      expect(usages()[0]).toMatchObject({ modelContextWindow: null, last: { totalTokens: 1200 } })
      query.emit({ type: 'assistant', message: { id: 'a2', role: 'assistant', content: [], usage: { input_tokens: 1500, output_tokens: 100 } } })
      await until(() => usages().length >= 3)
      expect(usages().at(-1)).toMatchObject({ modelContextWindow: 200_000, last: { totalTokens: 1600 } })
      expect(probe).toHaveBeenCalledTimes(1)
      expect(probe).toHaveBeenCalledWith({ detail: 'summary' })
    } finally {
      h.bridge.shutdown()
      delete (FakeQuery.prototype as Partial<QueryLike>).getContextUsage
    }
  })

  it('按分类读取上下文占用，会话进程未运行时不启动 Claude', async () => {
    const read = vi.fn(async () => ({ rawMaxTokens: 200_000, categories: [{ id: 'messages', name: 'Messages', tokens: 1200, kind: 'used', color: 'x' }] }))
    Object.assign(FakeQuery.prototype, { getContextUsage: read })
    const h = harness()
    try {
      await h.bridge.open({})
      request(h, 'idle', 'qingcode/contextUsage/read', { threadId: 'old-1' })
      expect((await response(h, 'idle')).result).toEqual({ available: false })
      expect(h.queries).toHaveLength(0)
      request(h, 'turn', 'turn/start', { threadId: 'old-1', input: [{ type: 'text', text: '你好' }] })
      await response(h, 'turn')
      request(h, 'usage', 'qingcode/contextUsage/read', { threadId: 'old-1' })
      expect((await response(h, 'usage')).result).toEqual({ available: true, window: 200_000,
        categories: [{ id: 'messages', name: 'Messages', tokens: 1200, kind: 'used' }] })
      expect(read).toHaveBeenLastCalledWith({ detail: 'summary' })
      read.mockRejectedValueOnce(new Error('busy'))
      request(h, 'failed', 'qingcode/contextUsage/read', { threadId: 'old-1' })
      expect((await response(h, 'failed')).error).toMatchObject({ code: -32603, message: '无法读取上下文占用' })
    } finally {
      h.bridge.shutdown()
      delete (FakeQuery.prototype as Partial<QueryLike>).getContextUsage
    }
  })

  it('元数据预读一次历史以回报会话模型，分页从最近轮次回读并复用同一份 SDK 快照', async () => {
    const readMessages = vi.fn(async () => [0, 1, 2].flatMap((index) => [
      { message: { id: `u${index}`, role: 'user', content: [{ type: 'text', text: `问题 ${index}` }] } },
      { message: { id: `a${index}`, role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: `回答 ${index}` }] } },
    ]))
    const h = harness({ getSessionMessages: readMessages })
    await h.bridge.open({})
    const threadId = 'old-1'
    request(h, 'metadata', 'thread/resume', { threadId, excludeTurns: true })
    expect((await response(h, 'metadata')).result).toMatchObject({
      thread: { id: threadId, historyMode: 'paginated', turns: [], model: 'claude-opus-5-5', reasoningEffort: null },
    })
    request(h, 'read-metadata', 'thread/read', { threadId, includeTurns: false })
    expect((await response(h, 'read-metadata')).result).toMatchObject({ thread: { turns: [], model: 'claude-opus-5-5' } })
    expect(readMessages).toHaveBeenCalledTimes(1)

    const params = { threadId, sortDirection: 'desc', limit: 1, itemsView: 'full' }
    request(h, 'latest', 'thread/turns/list', params)
    const latest = (await response(h, 'latest')).result as Json
    expect(latest).toMatchObject({
      data: [{ id: 'turn-old-1-4', items: [{ type: 'userMessage' }, { type: 'agentMessage', text: '回答 2' }] }],
      nextCursor: expect.any(String),
    })
    request(h, 'previous', 'thread/turns/list', { ...params, cursor: latest.nextCursor })
    expect((await response(h, 'previous')).result).toMatchObject({
      data: [{ id: 'turn-old-1-2' }],
      nextCursor: expect.any(String),
    })
    request(h, 'items', 'thread/items/list', { threadId, turnId: 'turn-old-1-4', sortDirection: 'desc', limit: 1 })
    expect((await response(h, 'items')).result).toMatchObject({
      data: [{ turnId: 'turn-old-1-4', item: { type: 'agentMessage', text: '回答 2' } }],
      nextCursor: expect.any(String),
    })
    expect(readMessages).toHaveBeenCalledTimes(1)
    expect(h.queries).toHaveLength(0)
    h.bridge.shutdown()
  })

  it('终端聊天只执行模型命令不占历史名额，出现正文后同一 ID 重新列出', async () => {
    const latest = { sessionId: 'pending', summary: '/model', firstPrompt: '/model', lastModified: 2_001, fileSize: 500 }
    const older = { sessionId: 'older', summary: '实际提问', lastModified: 1_000 }
    const messages = [
      '<local-command-caveat>ignore</local-command-caveat>',
      '<command-name>/model</command-name><command-args>sonnet</command-args>',
      '<local-command-stdout>Set model</local-command-stdout>',
    ]
    const read = vi.fn(async () => messages.map((content) => ({ message: { role: 'user', content } })))
    const h = harness({ listSessions: async (options) => options?.offset ? [older] : [latest], getSessionMessages: read })
    await h.bridge.open({})
    try {
      const params = { cwd: ['/work'], limit: 1 }
      for (const id of ['first', 'refresh']) {
        expect((await call(h, id, 'thread/list', params)).result).toMatchObject({
          data: [{ id: 'older' }], emptySessionIds: ['pending'],
        })
      }
      expect(read).toHaveBeenCalledTimes(1)
      expect(read).toHaveBeenCalledWith('pending', { dir: '/work' })
      messages.push('第一条消息')
      latest.lastModified++
      const result = (await call(h, 'after', 'thread/list', params)).result
      expect(result).toMatchObject({ data: [{ id: 'pending', preview: '第一条消息' }] })
      expect(result).not.toHaveProperty('emptySessionIds')
      expect(read).toHaveBeenCalledTimes(2)
      expect(h.queries).toHaveLength(0)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('只有图片的自动标题换成图片后面的正文，找到后不再重读历史', async () => {
    const image = { type: 'image' }
    const user = (content: unknown, extra = {}) => ({ message: { role: 'user', content }, ...extra })
    const text = (value: string) => ({ type: 'text', text: value })
    const sessions = [
      { sessionId: 'later', customTitle: 'Image', lastModified: 5_000, fileSize: 1 },
      { sessionId: 'cli', summary: '[Image #1]', lastModified: 4_000, fileSize: 1 },
      { sessionId: 'none', customTitle: 'Image attachment', lastModified: 3_000, fileSize: 1 },
      { sessionId: 'failed', customTitle: 'Image', lastModified: 2_000, fileSize: 1 },
      { sessionId: 'titled', customTitle: '[Image #2]偶现问题', lastModified: 1_000, fileSize: 1 },
    ]
    const read = vi.fn(async (id: string) => {
      if (id === 'failed') throw new Error('unavailable')
      if (id === 'none') return [user([image])]
      if (id === 'cli') return [user('后台通知', { origin: { kind: 'task-notification' } }), user([text('[Image #1] 对齐按钮\n第二行'), image], { origin: { kind: 'human' } })]
      return [user([image]), user([text('[Image: source: C:\\\\1.png]')], { isMeta: true }), user([image, text('[image.png] 这是啥？')])]
    })
    const h = harness({ listSessions: async () => sessions, getSessionMessages: read })
    await h.bridge.open({})
    try {
      const list = async (id: string) => (await call(h, id, 'thread/list', { cwd: '/work' })).result as { data: Array<{ name: string | null; preview: string }> }
      const titles = ({ data }: Awaited<ReturnType<typeof list>>) => data.map(({ name, preview }) => name || preview)
      const expected = ['这是啥？', '对齐按钮', 'Image attachment', 'Image', '偶现问题']
      expect(titles(await list('first'))).toEqual(expected)
      read.mockClear()
      sessions[0]!.lastModified++
      expect(titles(await list('again'))).toEqual(expected)
      expect(read.mock.calls.map(([id]) => id)).toEqual(['failed'])
    } finally {
      h.bridge.shutdown()
    }
  })

  it('空历史和本地命令不进列表，已命名、图片、技能、回复和读取失败的会话保留', async () => {
    const sessions = [
      { sessionId: 'empty', summary: '  ' }, { sessionId: 'cd', summary: '/cd' },
      { sessionId: 'effort', summary: '/effort' }, { sessionId: 'image' }, { sessionId: 'reply' },
      { sessionId: 'named', customTitle: '检查' }, { sessionId: 'skill', summary: '/review' }, { sessionId: 'failed' },
    ]
    const read = vi.fn(async (id: string) => {
      if (id === 'failed') throw new Error('unavailable')
      if (id === 'empty') return []
      if (id === 'reply') return [{ message: { role: 'assistant', content: '回复' } }]
      const content = id === 'image' ? [{ type: 'image' }] : '/' + id
      return [{ message: { role: 'user', content } }]
    })
    const h = harness({ listSessions: async () => sessions, getSessionMessages: read })
    await h.bridge.open({})
    try {
      const result = (await call(h, 'list', 'thread/list', { cwd: '/work' })).result
      expect(result).toMatchObject({
        data: ['image', 'reply', 'named', 'skill', 'failed'].map((id) => ({ id })),
        emptySessionIds: ['empty', 'cd', 'effort'],
      })
      expect(read.mock.calls.map(([id]) => id)).toEqual(['empty', 'cd', 'effort', 'image', 'reply', 'failed'])
    } finally {
      h.bridge.shutdown()
    }
  })

  it('跨项目查询按更新时间合并，并保留原项目目录', async () => {
    const h = harness({ listSessions: async (options) => {
      expect(options).toMatchObject({ limit: 2, includeWorktrees: false })
      return options?.dir === '/first' ? [
        { sessionId: 'a', lastModified: 1_000 },
        { sessionId: 'b', lastModified: 3_000 },
      ] : [
        { sessionId: 'c', lastModified: 2_000 },
      ]
    } })
    await h.bridge.open({})
    request(h, 'list', 'thread/list', { cwd: ['/first', '/second'], limit: 2 })
    expect((await response(h, 'list')).result).toMatchObject({
      data: [{ id: 'b', cwd: '/first' }, { id: 'c', cwd: '/second' }],
      nextCursor: null,
    })
    expect(h.queries).toHaveLength(0)
  })

  it('直接打开历史 ID 时找到原项目，找不到的 ID 返回错误', async () => {
    const h = harness()
    await h.bridge.open({})

    request(h, 'old', 'thread/resume', { threadId: 'old-1', cwd: '/another-project' })
    expect((await response(h, 'old')).result).toMatchObject({
      thread: { id: 'old-1', cwd: '/work', turns: [{ status: 'completed' }] },
    })
    request(h, 'missing', 'thread/read', { threadId: 'missing' })
    expect((await response(h, 'missing')).error).toMatchObject({ message: '未找到 Claude 对话' })
    expect(h.queries).toHaveLength(0)
  })

  it('open / thread / turn / delta / approval / completed / interrupt / attach', async () => {
    const sessionInfos = [{ sessionId: 'old-1', summary: '历史对话', cwd: '/work', lastModified: 1_700_000_000_000 }]
    const h = harness({ listSessions: async () => sessionInfos })
    const opened = await h.bridge.open({})
    expect(opened.initialize).toEqual({ userAgent: 'claude-bridge/2.1.331' })
    expect(opened.lastSeq).toBe(0)
    expect(opened.agentVersion).toBe('2.1.331')
    expect(h.bridge.status()).toEqual({ running: true, activeTurns: 0 })

    request(h, 'r-list', 'thread/list', { cwd: '/work' })
    const listed = await response(h, 'r-list')
    expect((listed.result as Json).data).toHaveLength(1)

    request(h, 'r-read', 'thread/read', { threadId: 'old-1' })
    const read = await response(h, 'r-read')
    expect(((read.result as Json).thread as Json).id).toBe('old-1')
    expect((((read.result as Json).thread as Json).turns as Json[])).toHaveLength(1)

    request(h, 'r-start', 'thread/start', { cwd: '/work' })
    const startedThread = await response(h, 'r-start')
    const threadId = ((startedThread.result as Json).thread as Json).id as string
    expect(threadId).toBeTypeOf('string')
    sessionInfos.push({ sessionId: threadId, summary: '新对话', cwd: '/work', lastModified: Date.now() })

    request(h, 'r-turn', 'turn/start', {
      threadId,
      input: [{ type: 'text', text: '只回复两个字：你好', text_elements: [] }],
    })
    const turnResult = await response(h, 'r-turn')
    const turn = (turnResult.result as Json).turn as Json
    expect(turn.status).toBe('inProgress')
    expect(turn.id).toBeTypeOf('string')
    await until(() => hasNote(h, 'turn/started'))
    expect(h.bridge.status().activeTurns).toBe(1)

    const query = h.queries[0]
    expect(query).toBeDefined()
    expect(query?.options?.includePartialMessages).toBe(true)
    expect(query?.options?.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' })
    expect(query?.options?.permissionMode).toBe('default')
    expect(query?.options?.pathToClaudeCodeExecutable).toBe('C:/fake/claude.exe')
    expect(query?.options?.sessionId).toBe(threadId)
    expect(query?.options?.resume).toBeUndefined()
    // 用户消息进入异步输入队列，而不是每轮重新创建 query。
    const prompt = query?.prompt as AsyncQueue<SDKUserMessage>
    expect(prompt).toBeInstanceOf(AsyncQueue)

    query?.emit({
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'msg-1' } },
    })
    query?.emit({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: '你好' },
      },
    })
    await until(() => hasNote(h, 'item/agentMessage/delta'))
    expect(note(h, 'item/agentMessage/delta').params).toMatchObject({ delta: '你好', threadId })

    query?.emit({
      type: 'assistant',
      message: {
        id: 'msg-1',
        role: 'assistant',
        content: [
          { type: 'text', text: '你好' },
          { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'echo qn-ok' } },
        ],
      },
    })
    await until(() => hasNote(h, 'turn/started') && h.recv.filter((e) => e.msg.method === 'item/started').length >= 2)

    // canUseTool → 广播审批请求；客户端首个响应生效并转成 SDK PermissionResult。
    const suggestions = [
      {
        type: 'addRules',
        rules: [{ toolName: 'Bash', ruleContent: 'echo' }],
        behavior: 'allow',
        destination: 'userSettings',
      },
    ]
    let permission: PermissionResult | null = null
    const canUseTool = query?.options?.canUseTool as (
      toolName: string,
      input: Record<string, unknown>,
      extra: Json,
    ) => Promise<PermissionResult>
    void canUseTool('Bash', { command: 'echo qn-ok' }, {
      signal: new AbortController().signal,
      toolUseID: 'tu-1',
      suggestions,
    }).then((result) => {
      permission = result
    })
    await until(() => h.recv.some((e) => e.msg.method === 'item/commandExecution/requestApproval'))
    const approval = h.recv.find((e) => e.msg.method === 'item/commandExecution/requestApproval')?.msg as Json
    expect(approval.params).toMatchObject({ command: 'echo qn-ok', threadId })
    request(h, 'list-active', 'thread/list', { cwd: '/work' })
    expect((await response(h, 'list-active')).result).toMatchObject({
      data: [{ id: threadId, status: { type: 'active', activeFlags: ['waitingOnApproval'] } }, { id: 'old-1' }],
    })
    request(h, 'read-active', 'thread/read', { threadId })
    const activeResult = (await response(h, 'read-active')).result
    expect(activeResult).toMatchObject({
      thread: { status: { type: 'active', activeFlags: ['waitingOnApproval'] } },
    })
    const activeThread = (activeResult as { thread: { turns: Json[] } }).thread
    expect(activeThread.turns.at(-1)).toMatchObject({ id: turn.id, status: 'inProgress' })
    const approvalId = approval.id as string
    h.bridge.handleClientMessage(1, { id: approvalId, result: { decision: 'acceptForSession' } })
    await until(() => permission !== null)
    expect(permission).toMatchObject({ behavior: 'allow' })
    expect((permission as unknown as Json).updatedPermissions).toEqual([
      { ...suggestions[0], destination: 'session' },
    ])
    await until(() => hasNote(h, 'serverRequest/resolved'))

    query?.emit({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'qn-ok', is_error: false }],
      },
    })
    query?.emit({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed_warning',
        rateLimitType: 'five_hour',
        utilization: 0.9,
        resetsAt: 1_800_000_000,
      },
    })
    query?.emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 10, output_tokens: 2 },
      total_cost_usd: 0.01,
      result: '你好',
    })
    await until(() => hasNote(h, 'turn/completed'))
    expect(h.bridge.status().activeTurns).toBe(0)
    expect(hasNote(h, 'thread/tokenUsage/updated')).toBe(true)
    expect(hasNote(h, 'account/rateLimits/updated')).toBe(true)
    const completed = (note(h, 'turn/completed').params as Json).turn as Json
    expect(completed.status).toBe('completed')

    request(h, 'r-limits', 'account/rateLimits/read', {})
    const limits = await response(h, 'r-limits')
    expect(((limits.result as Json).rateLimits as Json).primary).toMatchObject({ usedPercent: 90 })

    // 新版 CLI 每轮都在 unifiedWindows 里带 5h/7d 利用率，桥按两个窗口转发。
    const fiveHourReset = Math.floor(Date.now() / 1000) + 3600
    const sevenDayReset = fiveHourReset + 86_400
    query?.emit({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed',
        rateLimitType: 'five_hour',
        resetsAt: fiveHourReset,
        unifiedWindows: {
          five_hour: { utilization: 0.15, resetsAt: fiveHourReset, status: 'allowed' },
          seven_day: { utilization: 0.58, resetsAt: sevenDayReset, status: 'allowed' },
        },
      },
    })
    await until(() => h.recv.some((entry) =>
      ((entry.msg.params as Json | undefined)?.rateLimits as Json | undefined)?.limitId === 'claude-sdk-windows'))
    request(h, 'r-windows', 'account/rateLimits/read', {})
    expect(await response(h, 'r-windows')).toMatchObject({
      result: {
        rateLimits: {
          limitId: 'claude-sdk-windows',
          primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: fiveHourReset },
          secondary: { usedPercent: 58, windowDurationMins: 10080, resetsAt: sevenDayReset },
          observedAt: expect.any(Number),
        },
      },
    })

    const rejectionResetsAt = Math.floor(Date.now() / 1000) + 600
    query?.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: rejectionResetsAt } })
    await until(() => h.recv.some((entry) => {
      const snapshot = (entry.msg.params as Json | undefined)?.rateLimits as Json | undefined
      return snapshot?.rateLimitReachedType === 'rate_limit_reached'
    }))
    const rejection = { primary: null, rejectionResetsAt, observedAt: expect.any(Number), rateLimitReachedType: 'rate_limit_reached' }
    request(h, 'r-rejection', 'account/rateLimits/read', {})
    expect(await response(h, 'r-rejection')).toMatchObject({ result: { rateLimits: rejection } })

    request(h, 'r-unknown', 'account/login/start', {})
    const unsupported = await response(h, 'r-unknown')
    expect((unsupported.error as Json).code).toBe(-32601)

    // 第二轮：同一 query 的输入队列复用，中断后 SDK 的 error_during_execution → interrupted。
    request(h, 'r-turn2', 'turn/start', {
      threadId,
      input: [{ type: 'text', text: '用 Bash 运行 echo qn-ok' }],
    })
    const next = await response(h, 'r-turn2')
    expect(h.queries).toHaveLength(1)
    const nextTurnId = ((next.result as Json).turn as Json).id
    request(h, 'r-interrupt', 'turn/interrupt', { threadId, turnId: nextTurnId })
    await until(() => query?.interrupted === 1)
    query?.emit({ type: 'result', subtype: 'error_during_execution', errors: [], usage: {} })
    expect(await response(h, 'r-interrupt')).toMatchObject({ result: {} })
    await until(() => h.recv.filter((e) => e.msg.method === 'turn/completed').length === 2)
    const interrupted = h.recv
      .filter((e) => e.msg.method === 'turn/completed')
      .at(-1)?.msg.params as Json
    expect((interrupted.turn as Json).status).toBe('interrupted')

    // seq 递增、attach 回放所有 seq > 0 的广播，且按序在 res 之前下发。
    const seqs = h.recv.map((entry) => entry.seq)
    expect(seqs.every((seq, index) => index === 0 || seq > (seqs[index - 1] as number))).toBe(true)
    const before = h.sent.length
    const attached = h.bridge.attach(1, 0)
    expect(attached.lastSeq).toBe(h.recv.length)
    expect(attached.truncated).toBe(false)
    const replayed = h.sent.slice(before)
    expect(replayed).toHaveLength(h.recv.length)
    expect(replayed[0]?.msg.t).toBe('codex.recv')
    expect((replayed[0]?.msg as Json).seq).toBe(1)

    h.bridge.shutdown()
    expect(query?.closed).toBe(true)
    expect(h.bridge.status().running).toBe(false)
  }, 20_000)

  it('claude 可执行文件找不到时返回 agent_unavailable，且未 open 时发请求会报错', async () => {
    const h = harness({ failResolve: true })
    let error: unknown
    try {
      await h.bridge.open({ claudePath: 'C:/missing.exe' })
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(AgentHostError)
    expect((error as AgentHostError).code).toBe('agent_unavailable')

    request(h, 'r-early', 'thread/list', {})
    const early = await response(h, 'r-early')
    expect((early.error as Json).code).toBe(-32000)
  })

  it('turn/start 支持图片输入：SDK 收到图片块在前、文本在后，回显含 image 项', async () => {
    const h = harness()
    await h.bridge.open({})
    request(h, 'r-start', 'thread/start', { cwd: '/work' })
    const threadId = (((await response(h, 'r-start')).result as Json).thread as Json).id as string
    request(h, 'r-turn', 'turn/start', {
      threadId,
      input: [
        { type: 'text', text: '看这张图', text_elements: [] },
        { type: 'image', url: 'data:image/png;base64,QUJD' },
        { type: 'skill', name: 'review', path: '/x/SKILL.md' },
        { type: 'mention', name: 'a.txt', path: '/w/a.txt' },
      ],
    })
    const turn = ((await response(h, 'r-turn')).result as Json).turn as Json
    expect(((turn.items as Json[])[0]?.content as Json[])[0]).toEqual({
      type: 'image',
      url: 'data:image/png;base64,QUJD',
    })
    const prompt = h.queries[0]?.prompt as AsyncQueue<SDKUserMessage>
    const first = await prompt[Symbol.asyncIterator]().next()
    const content = (first.value as unknown as { message: { content: Json[] } }).message.content
    expect(content[0]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'QUJD' },
    })
    expect(content[1]?.type).toBe('text')
    expect(content[1]?.text).toBe('/review 看这张图\n\n附件文件（请按需读取）：\n- a.txt: /w/a.txt')
  })

  it('按轮应用用户选的权限，并使普通轮次恢复默认权限', async () => {
    const h = harness()
    await h.bridge.open()
    request(h, 'start', 'thread/start', { cwd: '/work' })
    const threadId = (((await response(h, 'start')).result as Json).thread as Json).id as string
    const input = [{ type: 'text', text: '检查文件' }]
    const send = async (id: string, mode?: string) => {
      request(h, id, 'turn/start', { threadId, input, claudePermissionMode: mode })
      expect(await response(h, id)).toHaveProperty('result.turn.status', 'inProgress')
    }
    const complete = async () => {
      h.queries.at(-1)?.emit({ type: 'result', subtype: 'success', is_error: false, usage: {} })
      await until(() => h.bridge.activeTurns === 0)
    }

    try {
      await send('plan', 'plan')
      expect(h.queries[0]?.options).toMatchObject({ permissionMode: 'plan' })
      expect(h.queries[0]?.options?.allowDangerouslySkipPermissions).toBeUndefined()
      await complete()

      await send('edit', 'acceptEdits')
      expect(h.queries).toHaveLength(1)
      expect(h.queries[0]?.permissionChanges).toEqual(['acceptEdits'])
      await complete()

      await send('auto', 'auto')
      expect(h.queries).toHaveLength(1)
      expect(h.queries[0]?.permissionChanges).toEqual(['acceptEdits', 'auto'])
      await complete()

      await send('bypass', 'bypassPermissions')
      expect(h.queries[0]?.closed).toBe(true)
      expect(h.queries[1]?.options).toMatchObject({
        resume: threadId,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
      })
      await complete()

      await send('default')
      expect(h.queries).toHaveLength(2)
      expect(h.queries[1]?.permissionChanges).toEqual(['default'])
      await complete()

      request(h, 'unknown', 'turn/start', { threadId, input, claudePermissionMode: 'unsupported' })
      expect((await response(h, 'unknown')).error).toMatchObject({ code: -32602 })
      expect(h.bridge.activeTurns).toBe(0)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('配置目录的改变只应用到后来启动的 query', async () => {
    const h = harness()
    const original = path.resolve('claude-original')
    const changed = path.resolve('claude-changed')
    const openThread = async (id: string) => {
      request(h, id, 'thread/start', { cwd: '/work' })
      return (((await response(h, id)).result as Json).thread as Json).id as string
    }
    const send = async (id: string, threadId: string) => {
      request(h, id, 'turn/start', { threadId, input: [{ type: 'text', text: '你好' }] })
      expect(await response(h, id)).toHaveProperty('result.turn.status', 'inProgress')
    }

    try {
      await h.bridge.open({ claudeConfigDir: original })
      const first = await openThread('first')
      await send('first-turn', first)
      expect(h.queries[0]?.options?.env?.CLAUDE_CONFIG_DIR).toBe(original)

      await expect(h.bridge.open({ claudeConfigDir: 'relative' })).rejects.toMatchObject({ code: 'params' })
      await h.bridge.open({ claudeConfigDir: changed })
      expect(h.queries[0]?.closed).toBe(false)
      expect(h.queries[0]?.options?.env?.CLAUDE_CONFIG_DIR).toBe(original)
      await send('second-turn', await openThread('second'))
      expect(h.queries[1]?.options?.env?.CLAUDE_CONFIG_DIR).toBe(changed)

      await h.bridge.open()
      await send('third-turn', await openThread('third'))
      expect(h.queries[2]?.options?.env?.CLAUDE_CONFIG_DIR).toBe(process.env.CLAUDE_CONFIG_DIR)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('配置目录隔离会话元数据、历史分页和已打开会话的命令', async () => {
    const first = path.resolve('profile-a')
    const second = path.resolve('profile-b')
    const sessionId = 'shared-session'
    const cwd = '/work'
    const sessionReader = vi.fn((directory: string) => {
      const name = path.basename(directory)
      const info = { sessionId, summary: name, cwd, lastModified: 1_700_000_000_000 }
      return {
        listSessions: async () => [info],
        getSessionInfo: async (id: string) => id === sessionId ? info : undefined,
        getSessionMessages: async () => [{
          uuid: 'history', message: { role: 'user', content: [{ type: 'text', text: name }] },
        }],
      }
    })
    const h = harness({ sessionReader })
    const rpc = async (id: string, method: string, params: Json) => {
      request(h, id, method, params)
      return response(h, id)
    }
    const skills = (id: string) => rpc(id, 'skills/list', { cwds: [cwd] })
    const turns = (id: string) => rpc(id, 'thread/turns/list', { threadId: sessionId })
    try {
      await h.bridge.open({ claudeConfigDir: first })
      expect(await skills('skills-before')).toHaveProperty('result.data.0.skills', [])
      expect(h.queries).toHaveLength(0)
      expect(await rpc('list-a', 'thread/list', { cwd })).toHaveProperty('result.data.0.preview', 'profile-a')
      expect(JSON.stringify(await turns('history-a'))).toContain('profile-a')
      await rpc('send-a', 'turn/start', { threadId: sessionId, input: [{ type: 'text', text: 'A' }] })
      const supported = vi.spyOn(h.queries[0]!, 'supportedCommands')
      const [skillsA, commandsA] = await Promise.all([
        skills('skills-a'), rpc('commands-a', 'qingcode/commands/list', { threadId: sessionId }),
      ])
      expect(skillsA).toHaveProperty('result.data.0.skills.0.name', 'profile-a')
      expect(commandsA).toHaveProperty('result.commands.0.name', 'profile-a')
      expect(supported).toHaveBeenCalledTimes(1)
      expect(await skills('skills-a-builtins')).toHaveProperty('result.data.0.skills.length', 1)
      expect(supported).toHaveBeenCalledTimes(2)

      await h.bridge.open({ claudeConfigDir: second })
      expect(await skills('skills-b-before')).toHaveProperty('result.data.0.skills', [])
      const history = JSON.stringify(await turns('history-b'))
      expect(history).toContain('profile-b')
      expect(history).not.toContain('profile-a')
      await rpc('send-b', 'turn/start', { threadId: sessionId, input: [{ type: 'text', text: 'B' }] })
      expect(h.queries.map((entry) => entry.options?.env?.CLAUDE_CONFIG_DIR)).toEqual([first, second])
      expect(await skills('skills-b-after')).toHaveProperty('result.data.0.skills.0.name', 'profile-b')
      expect(sessionReader).toHaveBeenCalledWith(first)
      expect(sessionReader).toHaveBeenCalledWith(second)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('turn/start 没有文本/图片/附件，或图片类型不支持时返回 -32602', async () => {
    const h = harness()
    await h.bridge.open({})
    request(h, 'r-start', 'thread/start', { cwd: '/work' })
    const threadId = (((await response(h, 'r-start')).result as Json).thread as Json).id as string
    request(h, 'r-empty', 'turn/start', { threadId, input: [] })
    expect(((await response(h, 'r-empty')).error as Json).code).toBe(-32602)
    request(h, 'r-bad', 'turn/start', {
      threadId,
      input: [{ type: 'image', url: 'data:image/bmp;base64,QUJD' }],
    })
    expect(((await response(h, 'r-bad')).error as Json).code).toBe(-32602)
  })

  it('skills/list 扫描传入 cwd 并返回 data 结构', async () => {
    const h = harness()
    await h.bridge.open({})
    request(h, 'r-skills', 'skills/list', { cwds: ['/definitely/not/here'] })
    const result = (await response(h, 'r-skills')).result as Json
    const data = result.data as Json[]
    expect(data).toHaveLength(1)
    expect(data[0]?.cwd).toBe('/definitely/not/here')
    expect(Array.isArray(data[0]?.skills)).toBe(true)
    expect(data[0]?.errors).toEqual([])
  })

  it('shutdown 会拒绝未决审批并清理会话', async () => {
    const h = harness()
    await h.bridge.open({})
    request(h, 'r-start', 'thread/start', { cwd: '/work' })
    const threadId = (((await response(h, 'r-start')).result as Json).thread as Json).id as string
    request(h, 'r-turn', 'turn/start', {
      threadId,
      input: [{ type: 'text', text: 'hi' }],
    })
    await response(h, 'r-turn')
    const query = h.queries[0]
    let denied: PermissionResult | null = null
    const canUseTool = query?.options?.canUseTool as (
      a: string,
      b: Record<string, unknown>,
      c: Json,
    ) => Promise<PermissionResult>
    void canUseTool('Read', {}, { signal: new AbortController().signal, toolUseID: 'tu' }).then(
      (result) => {
        denied = result
      },
    )
    await until(() => h.recv.some((e) => e.msg.method === 'item/commandExecution/requestApproval'))
    h.bridge.shutdown()
    await until(() => denied !== null)
    expect(denied).toEqual({ behavior: 'deny', message: 'server 正在退出' })
    expect(query?.closed).toBe(true)
  })
})

it('临时 Claude 查询在收起后可追问，显式结束才释放', async () => {
  const h = harness()
  await h.bridge.open({})
  request(h, 'new', 'thread/start', { cwd: '/work', ephemeral: true })
  const threadId = (((await response(h, 'new')).result as Json).thread as Json).id as string
  request(h, 'send', 'turn/start', { threadId, input: [{ type: 'text', text: '解释这段话', text_elements: [] }] })
  await response(h, 'send')
  const query = h.queries[0]!
  expect(query.options?.persistSession).toBe(false)
  request(h, 'busy', 'thread/unsubscribe', { threadId })
  expect(await response(h, 'busy')).toHaveProperty('error')
  expect(query.closed).toBe(false)
  query.emit({ type: 'result', subtype: 'success', usage: {} })
  await until(() => hasNote(h, 'turn/completed'))
  request(h, 'end', 'thread/unsubscribe', { threadId })
  expect((await response(h, 'end')).result).toEqual({ status: 'unsubscribed' })
  expect(query.closed).toBe(true)
  expect(note(h, 'thread/closed').params).toEqual({ threadId })
  h.bridge.shutdown()
})

it('Claude 临时分支从已保存的回复继承上下文，后续在同一个不落盘的查询里发送', async () => {
  const forkSession = vi.fn()
  const h = harness({
    forkSession,
    getSessionMessages: async () => [
      { uuid: 'm1', message: { role: 'user', content: [{ type: 'text', text: '历史问题' }] } },
      { uuid: 'm2', message: { role: 'assistant', content: [{ type: 'text', text: '历史回答' }] } },
    ],
  })
  try {
    await h.bridge.open({})
    expect(h.bridge.ephemeralForkAvailable).toBe(true)
    request(h, 'fork', 'thread/fork', { threadId: 'old-1', lastTurnId: 'turn-old-1-0', ephemeral: true, excludeTurns: true })
    const result = await response(h, 'fork')
    expect(result).toMatchObject({ result: { thread: { ephemeral: true, turns: [] } } })
    const threadId = ((result.result as Json).thread as Json).id as string
    expect(threadId).not.toBe('old-1')
    expect(h.queries).toHaveLength(0)
    expect(forkSession).not.toHaveBeenCalled()
    request(h, 'list', 'thread/list', { cwd: '/work' })
    expect((await response(h, 'list')).result).toMatchObject({ data: [{ id: 'old-1' }] })

    request(h, 'send', 'turn/start', { threadId, input: [{ type: 'text', text: '第一次追问' }] })
    expect(await response(h, 'send')).toHaveProperty('result')
    const query = h.queries[0]!
    expect(query.options).toMatchObject({
      sessionId: threadId, resume: 'old-1', resumeSessionAt: 'm2', forkSession: true, persistSession: false,
    })
    query.emit({ type: 'result', subtype: 'success', usage: {} })
    await until(() => h.bridge.activeTurns === 0)
    request(h, 'next', 'turn/start', { threadId, input: [{ type: 'text', text: '继续追问' }] })
    expect(await response(h, 'next')).toHaveProperty('result')
    expect(h.queries).toEqual([query])
    query.emit({ type: 'result', subtype: 'success', usage: {} })
    await until(() => h.bridge.activeTurns === 0)
    request(h, 'end', 'thread/unsubscribe', { threadId })
    expect(await response(h, 'end')).toMatchObject({ result: { status: 'unsubscribed' } })
    expect(query.closed).toBe(true)
    expect(note(h, 'thread/closed').params).toEqual({ threadId })
  } finally {
    h.bridge.shutdown()
  }
})

it('未经验证的旧 Claude 拒绝临时分支，避免调用会落盘的分支接口', async () => {
  const forkSession = vi.fn()
  const h = harness({ forkSession, version: '2.1.318' })
  try {
    await h.bridge.open({})
    expect(h.bridge.ephemeralForkAvailable).toBe(false)
    request(h, 'fork', 'thread/fork', { threadId: 'old-1', lastTurnId: 'turn-old-1-0', ephemeral: true })
    expect(await response(h, 'fork')).toMatchObject({ error: { code: -32601 } })
    expect(forkSession).not.toHaveBeenCalled()
  } finally {
    h.bridge.shutdown()
  }
})

/** 开一轮对话，返回轮次 id、假 query 和读取通知的辅助函数。 */
async function startedTurn(h: Harness) {
  const threadId = 'old-1'
  const first = '00000000-0000-4000-8000-000000000001'
  await h.bridge.open({})
  request(h, 'first', 'turn/start', { threadId, input: [{ type: 'text', text: '开始' }], clientUserMessageId: first })
  const turnId = ((await response(h, 'first')).result as { turn: { id: string } }).turn.id
  const notes = (method: string) => h.recv.filter(({ msg }) => msg.method === method).map(({ msg }) => msg.params as Json)
  return { threadId, first, turnId, query: h.queries[0]!, notes }
}

const messageStart = (extra: Json = {}) => ({
  type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'auto-msg' } }, ...extra,
})

const taskLevel = (...tasks: Json[]) => ({ type: 'system', subtype: 'background_tasks_changed', tasks })

describe('Claude 停止卡住的轮次', () => {
  it.each([true, false])('及时收到 SDK 回执=%s，也以轮次结束确认停止', async (ack) => {
    const h = harness()
    try {
      const { threadId, turnId, query, notes } = await startedTurn(h)
      query.interrupt = vi.fn(() => ack ? Promise.resolve() : new Promise<void>(() => {}))
      request(h, 'stop', 'turn/interrupt', { threadId, turnId })
      h.bridge.handleClientMessage(2, { id: 'duplicate', method: 'turn/interrupt', params: { threadId, turnId } })
      await until(() => vi.mocked(query.interrupt).mock.calls.length === 1)
      expect(h.bridge.activeTurns).toBe(1)
      query.emit({ type: 'result', subtype: 'error_during_execution' })
      expect((await response(h, 'stop')).result).toEqual({})
      expect((await response(h, 'duplicate')).result).toEqual({})
      expect(notes('turn/completed')).toMatchObject([{ turn: { id: turnId, status: 'interrupted' } }])
      expect(query.interrupt).toHaveBeenCalledOnce()
      expect(query.closed).toBe(false)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('停止超时关闭当前 query，已保存的对话在同一 ID 续接', async () => {
    const h = harness()
    try {
      const { threadId, turnId, query, notes } = await startedTurn(h)
      query.interrupt = () => new Promise(() => {})
      query.emit({ type: 'assistant', message: { id: 'running-command', content: [
        { type: 'tool_use', id: 'tool', name: 'Bash', input: { command: 'sleep 30' } },
      ] } })
      await until(() => notes('item/started').length > 0)
      vi.useFakeTimers()
      request(h, 'stop', 'turn/interrupt', { threadId, turnId })
      await vi.advanceTimersByTimeAsync(8_000)
      vi.useRealTimers()
      expect((await response(h, 'stop')).result).toEqual({})
      expect(query.closed).toBe(true)
      expect(notes('turn/completed')).toMatchObject([{ turn: { id: turnId, status: 'interrupted' } }])
      expect(notes('item/completed')).toContainEqual(expect.objectContaining({
        item: expect.objectContaining({ type: 'commandExecution', status: 'failed', exitCode: null }),
      }))
      request(h, 'again', 'turn/start', { threadId, input: [{ type: 'text', text: '继续' }] })
      expect((await response(h, 'again')).error).toBeUndefined()
      expect(h.queries[1]!.options?.resume).toBe(threadId)
    } finally {
      vi.useRealTimers()
      h.bridge.shutdown()
    }
  })

  it('首轮超时退出且没有落盘时，用原会话 ID 重开', async () => {
    const h = harness()
    try {
      await h.bridge.open({})
      const created = await call(h, 'new', 'thread/start', { cwd: '/work' })
      const threadId = ((created.result as Json).thread as Json).id as string
      const send = { threadId, input: [{ type: 'text', text: '开始' }] }
      await call(h, 'send', 'turn/start', send)
      vi.useFakeTimers()
      request(h, 'stop', 'turn/interrupt', { threadId })
      await vi.advanceTimersByTimeAsync(8_000)
      vi.useRealTimers()
      expect((await response(h, 'stop')).result).toEqual({})
      expect((await call(h, 'retry', 'turn/start', send)).error).toBeUndefined()
      expect(h.queries[1]!.options?.sessionId).toBe(threadId)
      expect(h.queries[1]!.options?.resume).toBeUndefined()
    } finally {
      vi.useRealTimers()
      h.bridge.shutdown()
    }
  })

  it('保留当前会话的后台任务，超时报告未确认且仍能重试', async () => {
    const h = harness()
    try {
      const { threadId, turnId, query, notes } = await startedTurn(h)
      let rejectOld!: (err: Error) => void
      const interrupt = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
        .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectOld = reject }))
      query.interrupt = interrupt
      query.emit(taskLevel({ task_id: 'build' }))
      await until(() => h.bridge.backgroundTasks === 1)
      vi.useFakeTimers()
      request(h, 'stop', 'turn/interrupt', { threadId, turnId })
      await vi.advanceTimersByTimeAsync(8_000)
      vi.useRealTimers()
      expect((await response(h, 'stop')).error).toMatchObject({ code: -32000 })
      expect(h.bridge.activeTurns).toBe(1)
      expect(query.closed).toBe(false)
      expect(h.bridge.backgroundTasks).toBe(1)
      request(h, 'retry', 'turn/interrupt', { threadId, turnId })
      await until(() => interrupt.mock.calls.length === 2)
      rejectOld(new Error('旧请求超时'))
      await sleep(0)
      query.emit({ type: 'result', subtype: 'error_during_execution', errors: ['Stopped'] })
      expect((await response(h, 'retry')).result).toEqual({})
      expect(notes('turn/completed')).toMatchObject([{ turn: { id: turnId, status: 'interrupted' } }])
    } finally {
      vi.useRealTimers()
      h.bridge.shutdown()
    }
  })

  it('等待撤回时原轮结束，迟到的请求不会停止下一轮', async () => {
    const h = harness()
    try {
      const { threadId, turnId, query, notes } = await startedTurn(h)
      let release!: (value: boolean) => void
      const withdraw = vi.fn(() => new Promise<boolean>((resolve) => { release = resolve }))
      Object.assign(query, { cancelAsyncMessage: withdraw })
      await call(h, 'steer', 'turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text: '补充' }] })
      request(h, 'stop', 'turn/interrupt', { threadId, turnId })
      await until(() => withdraw.mock.calls.length > 0)
      query.emit({ type: 'result', subtype: 'success' })
      expect((await response(h, 'stop')).result).toEqual({})
      await call(h, 'next', 'turn/start', { threadId, input: [{ type: 'text', text: '下一轮' }] })
      release(true)
      expect((await call(h, 'stale', 'turn/interrupt', { threadId, turnId })).error).toMatchObject({ code: -32602 })
      expect(query.interrupted).toBe(0)
      expect(notes('turn/started')).toHaveLength(2)
      expect(h.bridge.activeTurns).toBe(1)
    } finally {
      h.bridge.shutdown()
    }
  })
})

describe('Claude 后台任务与自行续跑', () => {
  it('后台任务运行期间不做空闲关闭，任务清空后重新计时', async () => {
    const h = harness({ idleTimeoutMs: 30 })
    try {
      const { query } = await startedTurn(h)
      query.emit(taskLevel({ task_id: 'build' }))
      query.emit({ type: 'result', subtype: 'success' })
      await sleep(120)
      expect(query.closed).toBe(false)
      expect(h.bridge.backgroundTasks).toBe(1)
      query.emit(taskLevel())
      await until(() => query.closed)
      expect(h.bridge.backgroundTasks).toBe(0)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('仅有 ambient 监听任务时照常空闲关闭', async () => {
    const h = harness({ idleTimeoutMs: 30 })
    try {
      const { query } = await startedTurn(h)
      query.emit(taskLevel({ task_id: 'watch', ambient: true }))
      query.emit({ type: 'result', subtype: 'success' })
      await until(() => query.closed)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('query 结束后清空后台任务计数', async () => {
    const h = harness()
    try {
      const { query } = await startedTurn(h)
      query.emit(taskLevel({ task_id: 'build' }))
      await until(() => h.bridge.backgroundTasks === 1)
      query.messages.close()
      await until(() => h.bridge.activeTurns === 0)
      expect(h.bridge.backgroundTasks).toBe(0)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('轮次外的主代理输出建立新轮次，子代理输出不建', async () => {
    const h = harness()
    try {
      const { threadId, turnId, query, notes } = await startedTurn(h)
      query.emit({ type: 'result', subtype: 'success' })
      await until(() => h.bridge.activeTurns === 0)

      query.emit(messageStart({ parent_tool_use_id: 'agent-tool' }))
      query.emit({ type: 'assistant', parent_tool_use_id: 'agent-tool', message: { id: 'child', content: [] } })
      await sleep(30)
      expect(notes('turn/started')).toHaveLength(1)

      query.emit(messageStart())
      query.emit({ type: 'assistant', message: { id: 'auto-msg', content: [{ type: 'text', text: '任务完成了' }] } })
      await until(() => notes('turn/started').length === 2)
      const autoId = (notes('turn/started')[1]!.turn as Json).id
      expect(autoId).not.toBe(turnId)
      expect(h.bridge.activeTurns).toBe(1)
      await until(() => notes('item/completed').some((params) => params.turnId === autoId))

      request(h, 'stop', 'turn/interrupt', { threadId })
      await until(() => query.interrupted === 1)
      query.emit({ type: 'result', subtype: 'error_during_execution' })
      await response(h, 'stop')
      await until(() => h.bridge.activeTurns === 0)
      expect(notes('turn/completed')[1]).toMatchObject({ turn: { id: autoId, status: 'interrupted' } })
    } finally {
      h.bridge.shutdown()
    }
  })

  it('权限模式未按请求生效时，下一轮重新设置所选模式', async () => {
    const h = harness()
    try {
      const { threadId, query } = await startedTurn(h)
      const requested: string[] = []
      let effective: 'default' | 'auto' = 'default'
      query.setPermissionMode = async (mode) => {
        requested.push(mode)
        return { mode: effective }
      }
      const next = async (id: string) => {
        query.emit({ type: 'result', subtype: 'success' })
        await until(() => h.bridge.activeTurns === 0)
        request(h, id, 'turn/start', { threadId, input: [{ type: 'text', text: id }], claudePermissionMode: 'auto' })
        expect(await response(h, id)).toHaveProperty('result')
      }
      await next('未生效')
      effective = 'auto'
      await next('重新设置')
      await next('已生效')
      expect(requested).toEqual(['auto', 'auto'])
    } finally {
      h.bridge.shutdown()
    }
  })

  it('发送准备期间 Claude 自行开始一轮时，输入并入该轮', async () => {
    const h = harness()
    try {
      const { threadId, query, notes } = await startedTurn(h)
      query.emit({ type: 'result', subtype: 'success' })
      await until(() => h.bridge.activeTurns === 0)
      query.setPermissionMode = async () => {
        query.emit(messageStart())
        await until(() => notes('turn/started').length === 2)
        return undefined
      }
      request(h, 'race', 'turn/start', {
        threadId, input: [{ type: 'text', text: '追加' }], claudePermissionMode: 'acceptEdits',
      })
      const raced = (await response(h, 'race')).result as { turn: Json }
      expect(notes('turn/started')).toHaveLength(2)
      expect(raced.turn.id).toBe((notes('turn/started')[1]!.turn as Json).id)
      expect(h.bridge.activeTurns).toBe(1)
      query.emit({ type: 'result', subtype: 'success' })
      await until(() => h.bridge.activeTurns === 0)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('发送准备失败不影响期间自行开始的轮次', async () => {
    const h = harness()
    try {
      const { threadId, query, notes } = await startedTurn(h)
      query.emit({ type: 'result', subtype: 'success' })
      await until(() => h.bridge.activeTurns === 0)
      query.setPermissionMode = async () => {
        query.emit(messageStart())
        await until(() => notes('turn/started').length === 2)
        throw new Error('切换失败')
      }
      request(h, 'race', 'turn/start', {
        threadId, input: [{ type: 'text', text: '追加' }], claudePermissionMode: 'acceptEdits',
      })
      expect(await response(h, 'race')).toHaveProperty('error')
      query.emit({ type: 'result', subtype: 'success' })
      await until(() => h.bridge.activeTurns === 0)
      expect(notes('turn/completed')).toHaveLength(2)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('引导自行续跑的轮次时，归属记为当前轮且不算开启轮次', async () => {
    const h = harness()
    const steer = '00000000-0000-4000-8000-000000000002'
    try {
      const { threadId, query, notes } = await startedTurn(h)
      query.emit({ type: 'result', subtype: 'success' })
      query.emit(messageStart())
      await until(() => notes('turn/started').length === 2)
      const autoId = (notes('turn/started')[1]!.turn as Json).id as string
      request(h, 'steer', 'turn/steer', {
        threadId, expectedTurnId: autoId, input: [{ type: 'text', text: '补充' }], clientUserMessageId: steer,
      })
      await response(h, 'steer')
      query.emit(messageStart({ user_message_uuid: steer }))
      await until(() => notes('item/completed').some((params) => (params.item as Json).id === steer))
      expect(notes('item/completed').find((params) => (params.item as Json).id === steer))
        .toMatchObject({ turnId: autoId, item: { steering: 'currentTurn' } })
      expect(notes('turn/started')).toHaveLength(2)
    } finally {
      h.bridge.shutdown()
    }
  })
})

describe('Claude 停止时的待处理引导', () => {
  const steer = '00000000-0000-4000-8000-000000000002'
  const later = '00000000-0000-4000-8000-000000000003'

  async function steeredThenStopped(h: Harness) {
    const turn = await startedTurn(h)
    request(h, 'steer', 'turn/steer', {
      threadId: turn.threadId, expectedTurnId: turn.turnId,
      input: [{ type: 'text', text: '补充' }], clientUserMessageId: steer,
    })
    await response(h, 'steer')
    request(h, 'stop', 'turn/interrupt', { threadId: turn.threadId })
    await until(() => turn.query.interrupted === 1)
    return turn
  }

  it.each([1, 0])('停止后才被取用的引导会再次中断（queued_turn_count=%i）', async (queued) => {
    const h = harness()
    try {
      const { first, query, notes } = await steeredThenStopped(h)
      query.emit({ type: 'result', subtype: 'error_during_execution', user_message_uuids: [first], queued_turn_count: queued })
      query.emit({ type: 'user', uuid: steer, isReplay: true, parent_tool_use_id: null })
      request(h, 'read-after-stopped-replay', 'thread/read', { threadId: 'old-1' })
      await response(h, 'read-after-stopped-replay')
      expect(notes('item/completed')).toEqual([])
      query.emit(messageStart({ user_message_uuid: steer }))
      await until(() => query.interrupted === 2)
      query.emit({ type: 'assistant', user_message_uuid: steer, message: { id: 'auto-msg', content: [] } })
      query.emit({ type: 'result', subtype: 'error_during_execution', user_message_uuid: steer, queued_turn_count: 0 })
      await until(() => notes('turn/completed').length === 2)
      expect(query.interrupted).toBe(2)
      expect(notes('turn/completed')[1]).toMatchObject({ turn: { status: 'interrupted' } })
      expect(h.bridge.activeTurns).toBe(0)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('已并入被停止轮次的引导不重复中断', async () => {
    const h = harness()
    try {
      const { first, query } = await steeredThenStopped(h)
      query.emit(messageStart({ user_message_uuids: [first, steer] }))
      query.emit({ type: 'result', subtype: 'error_during_execution', user_message_uuids: [first, steer], queued_turn_count: 0 })
      await until(() => h.bridge.activeTurns === 0)
      expect(query.interrupted).toBe(1)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('停止后的新消息与旧引导合并成一轮时不中断', async () => {
    const h = harness()
    try {
      const { threadId, first, query, notes } = await steeredThenStopped(h)
      query.emit({ type: 'result', subtype: 'error_during_execution', user_message_uuids: [first], queued_turn_count: 1 })
      await until(() => notes('turn/started').length === 2)
      request(h, 'later', 'turn/start', { threadId, input: [{ type: 'text', text: '新问题' }], clientUserMessageId: later })
      await response(h, 'later')
      query.emit(messageStart({ user_message_uuids: [steer, later], user_message_uuid: later }))
      query.emit({ type: 'result', subtype: 'success', user_message_uuids: [steer, later], queued_turn_count: 0 })
      await until(() => h.bridge.activeTurns === 0)
      expect(query.interrupted).toBe(1)
    } finally {
      h.bridge.shutdown()
    }
  })
})

describe('Claude 停止时撤回排队消息', () => {
  const steer = '00000000-0000-4000-8000-000000000002'

  async function steered(h: Harness, cancel: (uuid: string) => Promise<boolean>) {
    const turn = await startedTurn(h)
    const order: string[] = []
    Object.assign(turn.query, {
      cancelAsyncMessage: async (uuid: string) => {
        order.push(`cancel:${uuid}`)
        return cancel(uuid)
      },
    })
    turn.query.interrupt = async () => {
      turn.query.interrupted += 1
      order.push('interrupt')
    }
    request(h, 'steer', 'turn/steer', {
      threadId: turn.threadId, expectedTurnId: turn.turnId,
      input: [{ type: 'text', text: '补充' }], clientUserMessageId: steer,
    })
    await response(h, 'steer')
    return { ...turn, order }
  }

  it('先撤回再中断，撤回成功后不再二次中断', async () => {
    const h = harness()
    try {
      const { threadId, first, query, notes, order } = await steered(h, async () => true)
      request(h, 'stop', 'turn/interrupt', { threadId })
      await until(() => query.interrupted === 1)
      expect(order).toEqual([`cancel:${steer}`, 'interrupt'])
      query.emit({ type: 'result', subtype: 'error_during_execution', user_message_uuids: [first], queued_turn_count: 0 })
      expect((await response(h, 'stop')).result).toEqual({})
      await until(() => h.bridge.activeTurns === 0)
      expect(notes('turn/started')).toHaveLength(1)
      expect(notes('item/completed').some((params) => (params.item as Json).id === steer)).toBe(false)
    } finally {
      h.bridge.shutdown()
    }
  })

  it.each([
    ['返回 false', async () => false],
    ['抛错', async (): Promise<boolean> => { throw new Error('控制请求失败') }],
  ])('撤回%s时沿用二次中断', async (_name, cancel) => {
    const h = harness()
    try {
      const { threadId, first, query } = await steered(h, cancel)
      request(h, 'stop', 'turn/interrupt', { threadId })
      await until(() => query.interrupted === 1)
      query.emit({ type: 'result', subtype: 'error_during_execution', user_message_uuids: [first], queued_turn_count: 1 })
      await response(h, 'stop')
      query.emit(messageStart({ user_message_uuid: steer }))
      await until(() => query.interrupted === 2)
      query.emit({ type: 'result', subtype: 'error_during_execution', user_message_uuid: steer, queued_turn_count: 0 })
      await until(() => h.bridge.activeTurns === 0)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('撤回轮次中追加的消息，但不撤回开启本轮的消息', async () => {
    const h = harness()
    const appended = '00000000-0000-4000-8000-000000000004'
    try {
      const { threadId, query, order } = await steered(h, async () => true)
      request(h, 'append', 'turn/start', { threadId, input: [{ type: 'text', text: '追加' }], clientUserMessageId: appended })
      await response(h, 'append')
      request(h, 'stop', 'turn/interrupt', { threadId })
      await until(() => query.interrupted === 1)
      expect(order).toEqual([`cancel:${steer}`, `cancel:${appended}`, 'interrupt'])
      query.emit({ type: 'result', subtype: 'error_during_execution' })
      await response(h, 'stop')
    } finally {
      h.bridge.shutdown()
    }
  })

  it.each([false, true])('停止为排队引导预开的轮次（已回显=%s）', async (confirmed) => {
    const h = harness()
    try {
      const { threadId, first, query, notes, order } = await steered(h, async () => true)
      query.emit({ type: 'result', subtype: 'success', user_message_uuids: [first], queued_turn_count: 1 })
      await until(() => notes('turn/started').length === 2)
      if (confirmed) {
        query.emit({ type: 'user', uuid: steer, isReplay: true, parent_tool_use_id: null })
        await until(() => notes('item/completed').length === 1)
      }
      request(h, 'stop', 'turn/interrupt', { threadId })
      await until(() => query.interrupted === 1)
      expect(order).toEqual(confirmed ? ['interrupt'] : [`cancel:${steer}`, 'interrupt'])
      if (confirmed) {
        expect(h.bridge.activeTurns).toBe(1)
        query.emit({ type: 'result', subtype: 'error_during_execution', user_message_uuid: steer })
        await until(() => notes('turn/completed').length === 2)
      }
      await response(h, 'stop')
      expect(h.bridge.activeTurns).toBe(0)
      expect(notes('turn/completed')[1]).toMatchObject({ turn: { status: 'interrupted' } })
    } finally {
      h.bridge.shutdown()
    }
  })
})

describe('Claude 会话空闲状态', () => {
  const idle = { type: 'system', subtype: 'session_state_changed', state: 'idle' }
  const running = { ...idle, state: 'running' }
  const steer = '00000000-0000-4000-8000-000000000002'

  async function queueSteer(h: Harness) {
    const turn = await startedTurn(h)
    request(h, 'queued-steer', 'turn/steer', {
      threadId: turn.threadId, expectedTurnId: turn.turnId, clientUserMessageId: steer,
      input: [{ type: 'text', text: '补充问题' }],
    })
    expect((await response(h, 'queued-steer')).result).toEqual({ turnId: turn.turnId })
    return turn
  }

  it.each([true, false])('空闲且没有读到引导时收尾预开的轮次（idle 先于 result=%s）', async (idleFirst) => {
    const h = harness()
    try {
      const { first, threadId, query, notes } = await queueSteer(h)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      if (idleFirst) query.emit(idle)
      query.emit({ type: 'result', subtype: 'success', user_message_uuid: first, queued_turn_count: 1 })
      if (!idleFirst) query.emit(idle)
      query.emit({ type: 'stream_event', event: { type: 'ping' } })
      await vi.advanceTimersByTimeAsync(0)
      const waitingTurn = (notes('turn/started')[1]!.turn as Json).id
      expect(h.bridge.activeTurns).toBe(1)
      await vi.advanceTimersByTimeAsync(1500)
      expect(h.bridge.activeTurns).toBe(0)
      expect(notes('turn/completed')[1]).toMatchObject({ turn: { id: waitingTurn, items: [], status: 'completed' } })
      expect(notes('item/completed')).toEqual([])
      expect(query.interrupted).toBe(0)

      query.emit({ type: 'user', uuid: steer, session_id: threadId, isReplay: true, parent_tool_use_id: null })
      await vi.advanceTimersByTimeAsync(0)
      expect(notes('item/completed')).toHaveLength(1)
      const nextTurn = (notes('turn/started')[2]!.turn as Json).id
      expect(nextTurn).not.toBe(waitingTurn)
      expect(notes('item/completed')[0]).toMatchObject({ turnId: nextTurn, item: { id: steer, steering: 'nextTurn' } })
      query.emit({ type: 'result', subtype: 'success', user_message_uuid: steer })
      await vi.advanceTimersByTimeAsync(0)
      expect(h.bridge.activeTurns).toBe(0)
    } finally {
      h.bridge.shutdown()
      vi.useRealTimers()
    }
  })

  it('预开的轮次收到运行状态时等实际结果', async () => {
    const h = harness()
    try {
      const { first, query, notes } = await queueSteer(h)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      query.emit({ type: 'result', subtype: 'success', user_message_uuid: first, queued_turn_count: 1 })
      query.emit(idle)
      query.emit(running)
      await vi.advanceTimersByTimeAsync(1600)
      const nextTurn = (notes('turn/started')[1]!.turn as Json).id
      expect(h.bridge.activeTurns).toBe(1)
      query.emit({ type: 'result', subtype: 'success', user_message_uuid: steer })
      await vi.advanceTimersByTimeAsync(0)
      expect(h.bridge.activeTurns).toBe(0)
      expect(notes('item/completed')[0]).toMatchObject({ turnId: nextTurn, item: { id: steer, steering: 'nextTurn' } })
      expect(notes('turn/started')).toHaveLength(2)
    } finally {
      h.bridge.shutdown()
      vi.useRealTimers()
    }
  })

  it('等待撤回引导时保留该轮次，直到中断请求完成', async () => {
    const h = harness()
    try {
      const { first, threadId, query, notes } = await queueSteer(h)
      let finishWithdrawal!: (value: boolean) => void
      const withdrawal = new Promise<boolean>((resolve) => { finishWithdrawal = resolve })
      Object.assign(query, { cancelAsyncMessage: () => withdrawal })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      query.emit({ type: 'result', subtype: 'success', user_message_uuid: first, queued_turn_count: 1 })
      query.emit(idle)
      await vi.advanceTimersByTimeAsync(0)
      const nextTurn = (notes('turn/started')[1]!.turn as Json).id
      request(h, 'stop-queued', 'turn/interrupt', { threadId })
      await vi.advanceTimersByTimeAsync(1600)
      expect(query.interrupted).toBe(0)
      expect(h.bridge.activeTurns).toBe(1)

      finishWithdrawal(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(query.interrupted).toBe(1)
      expect(h.bridge.activeTurns).toBe(0)
      expect(notes('turn/completed')[1]).toMatchObject({ turn: { id: nextTurn, status: 'interrupted' } })
    } finally {
      h.bridge.shutdown()
      vi.useRealTimers()
    }
  })

  it('清除父会话标识并标明 QingCode 入口，同时禁用 Artifact 工具', async () => {
    vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'cli')
    vi.stubEnv('CLAUDECODE', '1')
    vi.stubEnv('CLAUDE_CODE_SSE_PORT', '12345')
    vi.stubEnv('CLAUDE_AGENT_SDK_VERSION', '0.0.1')
    const h = harness()
    try {
      const { query } = await startedTurn(h)
      const env = query.options?.env ?? {}
      expect(env.CLAUDE_CODE_ENTRYPOINT).toBe('qingcode')
      for (const key of ['CLAUDECODE', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_AGENT_SDK_VERSION']) {
        expect(env).not.toHaveProperty(key)
      }
      expect(query.options?.disallowedTools).toEqual(['Artifact', 'ArtifactComments', 'ArtifactData'])
    } finally {
      h.bridge.shutdown()
      vi.unstubAllEnvs()
    }
  })

  it('项目附加目录交给 additionalDirectories，并读取其中的 CLAUDE.md', async () => {
    const extra = mkdtempSync(path.join(tmpdir(), 'qn-claude-extra-'))
    const extraDirs = new ProjectExtraDirs()
    extraDirs.set([{ cwd: '/work', dirs: [extra, path.join(extra, 'missing')] }])
    const h = harness({ extraDirs })
    try {
      const { query } = await startedTurn(h)
      expect(query.options?.additionalDirectories).toEqual([extra])
      expect(query.options?.env?.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD).toBe('1')
    } finally {
      h.bridge.shutdown()
      rmSync(extra, { recursive: true, force: true })
    }
  })

  it('.agents 技能以本地插件交给 SDK，并出现在技能列表中', async () => {
    const skill = { name: 'agents:deploy', description: '发布', path: '/work/.agents/skills/deploy/SKILL.md', scope: 'repo' as const }
    const plugin = vi.fn(async () => ({ dir: '/state/agents-plugin', skills: [skill] }))
    const h = harness({ agentsSkills: { plugin } as unknown as ClaudeAgentsSkills })
    try {
      const { query } = await startedTurn(h)
      expect(query.options?.plugins).toEqual([{ type: 'local', path: '/state/agents-plugin' }])
      request(h, 'r-agents-skills', 'skills/list', { cwds: ['/definitely/not/here'] })
      const [entry] = ((await response(h, 'r-agents-skills')).result as { data: { skills: Json[] }[] }).data
      expect(entry?.skills).toContainEqual(expect.objectContaining({ name: 'agents:deploy', path: skill.path, enabled: true }))
    } finally {
      h.bridge.shutdown()
    }
  })

  it('没有附加目录时不传相关选项', async () => {
    const h = harness()
    try {
      const { query } = await startedTurn(h)
      expect(query.options).not.toHaveProperty('additionalDirectories')
      expect(query.options?.env).not.toHaveProperty('CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD')
    } finally {
      h.bridge.shutdown()
    }
  })

  it('普通轮次等待结果，自行开始的轮次可由空闲状态收尾', async () => {
    const h = harness()
    try {
      const { query, notes } = await startedTurn(h)
      expect(query.options?.env?.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS).toBe('1')
      query.emit(idle)
      await sleep(30)
      expect(h.bridge.activeTurns).toBe(1)
      query.emit({ type: 'result', subtype: 'success' })
      query.emit(messageStart())
      query.emit({ type: 'assistant', message: { id: 'auto-msg', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } })
      query.emit({ ...idle, state: 'running' })
      await until(() => notes('item/started').length === 1)
      expect(h.bridge.activeTurns).toBe(1)
      query.emit(idle)
      await until(() => h.bridge.activeTurns === 0)
      expect(notes('turn/completed')[1]).toMatchObject({ turn: { status: 'completed', items: [{ status: 'completed' }] } })
    } finally {
      h.bridge.shutdown()
    }
  })

  it('自行开始的轮次并入用户输入后不再由空闲状态收尾', async () => {
    const h = harness()
    try {
      const { threadId, query, notes } = await startedTurn(h)
      query.emit({ type: 'result', subtype: 'success' })
      query.emit(messageStart())
      await until(() => notes('turn/started').length === 2)
      request(h, 'append', 'turn/start', { threadId, input: [{ type: 'text', text: '追加' }] })
      await response(h, 'append')
      query.emit(idle)
      await sleep(30)
      expect(h.bridge.activeTurns).toBe(1)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('后台任务通知触发续跑时，收到运行状态即开轮次，重试提示归入该轮，空闲时收尾', async () => {
    const h = harness()
    try {
      const { query, notes } = await startedTurn(h)
      query.emit({ type: 'result', subtype: 'success' })
      query.emit(idle)
      await until(() => h.bridge.activeTurns === 0)

      query.emit({ type: 'system', subtype: 'task_notification', task_id: 'build', status: 'completed', summary: '编译完成' })
      query.emit(running)
      await until(() => notes('turn/started').length === 2)
      const autoId = (notes('turn/started')[1]!.turn as Json).id
      expect(h.bridge.activeTurns).toBe(1)

      // 首个输出前的重试提示也要带上轮次，客户端才能显示“正在重试”。
      query.emit({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: 529, error: 'overloaded' })
      await until(() => notes('error').length === 1)
      expect(notes('error')[0]).toMatchObject({ turnId: autoId, willRetry: true })

      query.emit(messageStart())
      query.emit({ type: 'assistant', message: { id: 'auto-msg', content: [{ type: 'text', text: '编译通过' }] } })
      await until(() => notes('item/completed').some((params) => params.turnId === autoId))
      expect(notes('turn/started')).toHaveLength(2)

      query.emit(idle)
      await until(() => h.bridge.activeTurns === 0)
      expect(notes('turn/completed')[1]).toMatchObject({ turn: { id: autoId, status: 'completed' } })
    } finally {
      h.bridge.shutdown()
    }
  })

  it('运行状态开出的轮次中用户发送并入该轮，等实际结果收尾', async () => {
    const h = harness()
    try {
      const { threadId, query, notes } = await startedTurn(h)
      query.emit({ type: 'result', subtype: 'success' })
      await until(() => h.bridge.activeTurns === 0)
      query.emit(running)
      await until(() => notes('turn/started').length === 2)
      const autoId = (notes('turn/started')[1]!.turn as Json).id

      request(h, 'append', 'turn/start', { threadId, input: [{ type: 'text', text: '全部做完了？' }] })
      const appended = (await response(h, 'append')).result as { turn: Json }
      expect(appended.turn.id).toBe(autoId)
      expect(notes('turn/started')).toHaveLength(2)

      query.emit(idle)
      await sleep(30)
      expect(h.bridge.activeTurns).toBe(1)
      query.emit({ type: 'result', subtype: 'success' })
      await until(() => h.bridge.activeTurns === 0)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('用户轮次进行中的运行状态不另开轮次', async () => {
    const h = harness()
    try {
      const { query, notes } = await startedTurn(h)
      query.emit(running)
      await sleep(30)
      expect(notes('turn/started')).toHaveLength(1)
      query.emit({ type: 'result', subtype: 'success' })
      query.emit(idle)
      await until(() => h.bridge.activeTurns === 0)
      expect(notes('turn/started')).toHaveLength(1)
    } finally {
      h.bridge.shutdown()
    }
  })
})

describe('Claude 进程内唤醒保活', () => {
  function schedule(query: FakeQuery) {
    query.emit({ type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'wake', name: 'ScheduleWakeup', input: { delaySeconds: 2400 } },
    ] } })
    query.emit({ type: 'user', tool_use_result: { scheduledFor: Date.now() + 2400_000 }, message: {
      content: [{ type: 'tool_result', tool_use_id: 'wake', content: 'ok' }],
    } })
  }

  it('空闲计时不会关闭 CLI，重连可见，触发后的轮次结束再回收', async () => {
    const h = harness({ idleTimeoutMs: 40 })
    try {
      const { query, threadId, notes } = await startedTurn(h)
      schedule(query)
      query.emit({ type: 'result', subtype: 'success' })
      await until(() => h.bridge.activeTurns === 0)
      await sleep(85)
      expect(query.closed).toBe(false)
      expect(h.bridge.hasScheduledWork).toBe(true)
      expect(h.bridge.backgroundTaskSnapshot().params.threads).toMatchObject([{ threadId, tasks: [],
        wakeup: { id: expect.stringMatching(/^wake-/), count: 1, nextAt: expect.any(Number) } }])
      const submit = query.options!.hooks!.UserPromptSubmit![0]!.hooks.at(-1)!
      await submit({ hook_event_name: 'UserPromptSubmit', session_id: threadId, transcript_path: '', cwd: '/work',
        source: 'loop_wakeup', prompt: '' }, undefined, { signal: new AbortController().signal })
      expect(h.bridge.hasScheduledWork).toBe(false)
      expect(h.bridge.activeTurns).toBe(1)
      expect(notes('turn/started')).toHaveLength(2)
      query.emit({ type: 'result', subtype: 'success' })
      await until(() => query.closed)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('40 分钟单次唤醒未发生时预留 10 分钟，再完整等待 30 分钟才关闭', async () => {
    const minute = 60_000
    const h = harness({ idleTimeoutMs: 30 * minute })
    try {
      const { query } = await startedTurn(h)
      vi.useFakeTimers()
      schedule(query)
      query.emit({ type: 'result', subtype: 'success' })
      await vi.advanceTimersByTimeAsync(50 * minute - 1)
      expect(h.bridge.hasScheduledWork).toBe(true)
      expect(query.closed).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(h.bridge.hasScheduledWork).toBe(false)
      await vi.advanceTimersByTimeAsync(30 * minute - 1)
      expect(query.closed).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(query.closed).toBe(true)
    } finally {
      h.bridge.shutdown()
      vi.useRealTimers()
    }
  })

  it.each(['stop', 'interrupt', 'exit'])('停止等待、用户中断与 CLI 退出后移除状态（%s）', async (mode) => {
    const h = harness()
    try {
      const { query, threadId, turnId } = await startedTurn(h)
      schedule(query)
      await until(() => h.bridge.hasScheduledWork)
      if (mode === 'stop') {
        const taskId = h.bridge.backgroundTaskSnapshot().params.threads[0]!.wakeup!.id
        const stop = (id: string) => call(h, id, 'qingcode/backgroundTasks/stop', { threadId, taskId })
        expect((await stop('busy')).error?.code).toBe(-32602)
        query.emit({ type: 'result', subtype: 'success' })
        await until(() => h.bridge.activeTurns === 0)
        expect((await stop('now')).result).toEqual({})
        expect(query.closed).toBe(true)
        expect((await stop('stale')).error?.code).toBe(-32602)
      } else if (mode === 'interrupt') {
        query.interrupt = async () => query.emit({ type: 'result', subtype: 'error_during_execution' })
        expect((await call(h, 'interrupt', 'turn/interrupt', { threadId, turnId })).result).toEqual({})
      } else query.messages.close()
      await until(() => !h.bridge.hasScheduledWork)
      expect(h.bridge.backgroundTaskSnapshot().params.threads).toEqual([])
    } finally {
      h.bridge.shutdown()
    }
  })
})

describe('Claude 的 qingcode 方法', () => {
  it('MCP 操作只管理空闲会话中已发现的服务', async () => {
    const h = harness()
    try {
      await h.bridge.open({})
      const method = 'qingcode/mcp/control'
      const { threadId, query } = await startedTurn(h)
      const reconnectMcpServer = vi.fn(async (_name: string) => undefined)
      const toggleMcpServer = vi.fn(async (_name: string, _enabled: boolean) => undefined)
      Object.assign(query, { reconnectMcpServer, toggleMcpServer, mcpServerStatus: async () => [
        { name: 'catalog', status: 'connected' },
      ] })
      const target = { threadId, name: 'catalog' }
      expect((await call(h, 'busy', method, { ...target, action: 'disable' })).error?.code).toBe(-32602)
      expect(toggleMcpServer).not.toHaveBeenCalled()
      query.emit({ type: 'result', subtype: 'success', session_id: threadId })
      await until(() => h.bridge.activeTurns === 0)
      expect((await call(h, 'unknown', method, { ...target, name: 'other', action: 'enable' })).error?.code).toBe(-32602)
      expect((await call(h, 'invalid', method, { ...target, action: 'start' })).error?.code).toBe(-32602)
      expect((await call(h, 'status', 'qingcode/mcp/status', { threadId })).result).toMatchObject({
        servers: [{ canReconnect: true, canToggle: true }],
      })
      expect((await call(h, 'reconnect', method, { ...target, action: 'reconnect' })).result).toEqual({})
      expect((await call(h, 'enable', method, { ...target, action: 'enable' })).result).toEqual({})
      expect((await call(h, 'disable', method, { ...target, action: 'disable' })).result).toEqual({})
      expect(reconnectMcpServer.mock.calls).toEqual([['catalog']])
      expect(toggleMcpServer.mock.calls).toEqual([['catalog', true], ['catalog', false]])
    } finally {
      h.bridge.shutdown()
    }
  })

  it('保留背景任务父任务和当前运行的进度，忽略旧运行的通知', async () => {
    const h = harness()
    try {
      await h.bridge.open({})
      const { threadId, query, notes } = await startedTurn(h)
      const snapshot = (id: string) => taskLevel(
        { task_id: 'parent', task_type: 'local_agent', description: '实施' },
        { task_id: 'child', parent_task_id: 'parent', run_id: id, task_type: 'local_bash', description: '验收' },
      )
      const progress = (runId: string, summary: string) => query.emit({ type: 'system', subtype: 'task_progress',
        task_id: 'child', run_id: runId, summary, last_tool_name: 'Bash', usage: { tool_uses: 3 } })
      const updates = () => notes('qingcode/backgroundTasks/updated')
      query.emit(snapshot('run-1'))
      progress('run-1', '检查完成')
      query.emit(snapshot('run-1'))
      await until(() => updates().length === 3)
      expect(updates().at(-1)).toMatchObject({ threadId, tasks: [{ id: 'parent' }, {
        id: 'child', parentTaskId: 'parent', runId: 'run-1', progress: { summary: '检查完成', lastTool: 'Bash', toolCalls: 3 },
      }] })
      query.emit(snapshot('run-2'))
      progress('run-1', '旧结果')
      await until(() => updates().length === 4)
      expect((await call(h, 'list', 'qingcode/backgroundTasks/list', { threadId })).result).toEqual({ tasks: [
        { id: 'parent', type: 'local_agent', description: '实施', startedAt: expect.any(Number) },
        { id: 'child', parentTaskId: 'parent', runId: 'run-2', type: 'local_bash', description: '验收', startedAt: expect.any(Number) },
      ] })
    } finally {
      h.bridge.shutdown()
    }
  })

  it('推送并列出后台任务、按 ID 停止，进程结束后清空', async () => {
    const h = harness()
    try {
      await h.bridge.open({})
      expect((await call(h, 'empty', 'qingcode/backgroundTasks/list', { threadId: 'old-1' })).result).toEqual({ tasks: [] })
      expect(h.queries).toHaveLength(0)
      const { threadId, query, notes } = await startedTurn(h)
      const stopped: string[] = []
      Object.assign(query, { stopTask: async (id: string) => { stopped.push(id) } })
      query.emit(taskLevel({ task_id: 'build', task_type: 'local_bash', description: '构建' }, { task_id: 'watch', ambient: true }))
      await until(() => notes('qingcode/backgroundTasks/updated').length === 1)
      const tasks = [{ id: 'build', type: 'local_bash', description: '构建', startedAt: expect.any(Number) }]
      expect(notes('qingcode/backgroundTasks/updated')[0]).toEqual({ threadId, tasks })
      expect((await call(h, 'list', 'qingcode/backgroundTasks/list', { threadId })).result).toEqual({ tasks })
      expect((await call(h, 'stop', 'qingcode/backgroundTasks/stop', { threadId, taskId: 'build' })).result).toEqual({})
      expect(stopped).toEqual(['build'])
      query.messages.close()
      await until(() => notes('qingcode/backgroundTasks/updated').length === 2)
      expect(notes('qingcode/backgroundTasks/updated')[1]).toEqual({ threadId, tasks: [] })
      expect((await call(h, 'gone', 'qingcode/backgroundTasks/stop', { threadId, taskId: 'build' })).error?.code).toBe(-32602)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('命令列表只读运行中的会话进程，认证命令由目标机处理', async () => {
    const h = harness()
    try {
      await h.bridge.open({})
      expect((await call(h, 'cold', 'qingcode/commands/list', { threadId: 'old-1' })).result).toEqual({ commands: [] })
      expect(h.queries).toHaveLength(0)
      const { threadId, turnId, query } = await startedTurn(h)
      query.supportedCommands = async () => [
        { name: '/compact', description: '压缩', argumentHint: '' },
        { name: 'review', description: '审查', argumentHint: '<pr>' },
        { name: '/login' },
        { name: 'logout' },
      ]
      expect((await call(h, 'warm', 'qingcode/commands/list', { threadId })).result).toEqual({ commands: [
        { name: 'compact', description: '压缩' }, { name: 'review', description: '审查', argumentHint: '<pr>' },
      ] })
      const authError = '请在目标机的 Claude Code 中管理登录和认证'
      expect((await call(h, 'login', 'turn/start', { threadId, input: [{ type: 'text', text: '/login' }] })).error?.message).toBe(authError)
      expect((await call(h, 'logout', 'turn/steer', { threadId, expectedTurnId: turnId,
        input: [{ type: 'skill', name: 'logout' }],
      })).error?.message).toBe(authError)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('文件回滚拒绝活动轮次，按轮次找到检查点', async () => {
    const prompt = '00000000-0000-4000-8000-00000000000a'
    const h = harness({ getSessionMessages: async () => [
      { uuid: prompt, message: { role: 'user', content: '历史问题' } },
    ] })
    try {
      const { threadId, turnId, first, query } = await startedTurn(h)
      expect(query.options?.enableFileCheckpointing).toBe(true)
      const calls: unknown[] = []
      Object.assign(query, { rewindFiles: async (id: string, options: unknown) => {
        calls.push([id, options])
        return { canRewind: true, filesChanged: ['a.ts'], insertions: 2, deletions: 1 }
      } })
      const params = { threadId, turnId, dryRun: true }
      expect((await call(h, 'busy', 'qingcode/files/rewind', params)).error?.message).toBe('请先停止当前轮次')
      query.emit({ type: 'result', subtype: 'success' })
      await until(() => h.bridge.activeTurns === 0)
      expect((await call(h, 'unsure', 'qingcode/files/rewind', { threadId, turnId })).error?.code).toBe(-32602)
      expect((await call(h, 'live', 'qingcode/files/rewind', params)).result)
        .toEqual({ canRewind: true, filesChanged: ['a.ts'], insertions: 2, deletions: 1 })
      await call(h, 'old', 'qingcode/files/rewind', { threadId, turnId: `turn-${threadId}-0`, dryRun: false })
      expect(calls).toEqual([[first, { dryRun: true }], [prompt, { dryRun: false }]])
      expect((await call(h, 'unknown', 'qingcode/files/rewind', { ...params, turnId: 'nope' })).error?.code).toBe(-32602)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('进程不在时恢复原会话回滚，不发送任何输入，期间拒绝新消息', async () => {
    const h = harness({ getSessionMessages: async () => [
      { uuid: 'prompt', message: { role: 'user', content: '历史问题' } },
    ] })
    let finish: (value: unknown) => void = () => undefined
    const prototype = FakeQuery.prototype as FakeQuery & { rewindFiles?: () => Promise<unknown> }
    prototype.rewindFiles = () => new Promise((resolve) => { finish = resolve })
    try {
      await h.bridge.open({})
      request(h, 'rewind', 'qingcode/files/rewind', { threadId: 'old-1', turnId: 'turn-old-1-0', dryRun: false })
      await until(() => h.queries.length === 1)
      expect(h.queries[0]!.options).toMatchObject({ resume: 'old-1', enableFileCheckpointing: true })
      expect((await call(h, 'send', 'turn/start', { threadId: 'old-1', input: [{ type: 'text', text: '新问题' }] })).error?.message)
        .toBe('正在回滚文件，请稍后重试')
      finish({ canRewind: true, skippedLinks: 2 })
      expect((await response(h, 'rewind')).result).toEqual({
        canRewind: true, filesChanged: [], insertions: 0, deletions: 0, error: '有 2 个链接类文件未恢复',
      })
      expect(Reflect.get(h.queries[0]!.prompt as object, 'values')).toEqual([])
    } finally {
      delete prototype.rewindFiles
      h.bridge.shutdown()
    }
  })

  it('持久会话声明逐任务停止，停止轮次只调用一次中断', async () => {
    const h = harness()
    try {
      const { threadId, query } = await startedTurn(h)
      expect(query.options?.perTaskStopAffordance).toBe(true)
      request(h, 'interrupt', 'turn/interrupt', { threadId })
      await until(() => query.interrupted === 1)
      query.emit({ type: 'result', subtype: 'error_during_execution' })
      expect((await response(h, 'interrupt')).result).toEqual({})
      expect(query.interrupted).toBe(1)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('临时会话不建检查点，也不能回滚', async () => {
    const h = harness()
    try {
      await h.bridge.open({})
      const started = await call(h, 'new', 'thread/start', { cwd: '/work', ephemeral: true })
      const threadId = (started.result as { thread: Json }).thread.id as string
      await call(h, 'send', 'turn/start', { threadId, input: [{ type: 'text', text: 'hi' }] })
      expect(h.queries[0]!.options?.enableFileCheckpointing).toBeUndefined()
      // 侧聊没有后台任务列表，停止时应一并结束任务。
      expect(h.queries[0]!.options?.perTaskStopAffordance).toBeUndefined()
      expect((await call(h, 'rewind', 'qingcode/files/rewind', { threadId, turnId: 't', dryRun: true })).error?.message)
        .toBe('临时对话不支持回滚文件')
    } finally {
      h.bridge.shutdown()
    }
  })
})

describe('Claude 计划、子代理与访问模式', () => {
  it('进行中的轮次重开时带清单，子代理审批归到所属卡片', async () => {
    const h = harness()
    try {
      const { threadId, query, notes } = await startedTurn(h)
      query.emit({ type: 'assistant', message: { id: 'm1', content: [
        { type: 'tool_use', id: 'todo', name: 'TodoWrite', input: { todos: [{ content: '一', status: 'pending' }] } },
        { type: 'tool_use', id: 'agent', name: 'Agent', input: {} },
      ] } })
      query.emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'todo', content: 'ok' }] } })
      query.emit({ type: 'assistant', parent_tool_use_id: 'agent', message: { id: 'child', content: [
        { type: 'tool_use', id: 'child-bash', name: 'Bash', input: { command: 'ls' } },
      ] } })
      await until(() => notes('item/started').length === 3)
      const plan = [{ step: '一', status: 'pending' }]
      expect(notes('turn/plan/updated')).toEqual([expect.objectContaining({ threadId, plan })])
      request(h, 'read', 'thread/read', { threadId })
      const thread = ((await response(h, 'read')).result as { thread: { turns: Json[] } }).thread
      expect(thread.turns.at(-1)).toMatchObject({ status: 'inProgress', plan: { explanation: null, plan } })
      const card = notes('item/started').at(-1)!.itemId
      void query.options?.canUseTool?.('Bash', { command: 'ls' },
        { signal: new AbortController().signal, toolUseID: 'child-bash' } as never)
      await until(() => notes('item/commandExecution/requestApproval').length === 1)
      expect(notes('item/commandExecution/requestApproval')[0]?.itemId).toBe(card)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('经过审批的工具完成时以答复时间为开始时间', async () => {
    const h = harness()
    try {
      const { query, notes } = await startedTurn(h)
      query.emit({ type: 'assistant', message: { id: 'm1', content: [
        { type: 'tool_use', id: 'asked', name: 'Bash', input: { command: 'ls' } },
        { type: 'tool_use', id: 'free', name: 'Bash', input: { command: 'pwd' } },
      ] } })
      await until(() => notes('item/started').length === 2)
      void query.options?.canUseTool?.('Bash', { command: 'ls' }, { signal: new AbortController().signal, toolUseID: 'asked' } as never)
      await until(() => notes('item/commandExecution/requestApproval').length === 1)
      const before = Date.now()
      const approval = h.recv.find(({ msg }) => msg.method === 'item/commandExecution/requestApproval')!.msg
      h.bridge.handleClientMessage(1, { id: approval.id, result: { decision: 'accept' } })
      for (const id of ['asked', 'free']) {
        query.emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } })
      }
      await until(() => notes('item/completed').length === 2)
      const [asked, free] = notes('item/completed').map((params) => params.item as Json)
      expect(asked!.startedAtMs).toBeGreaterThanOrEqual(before)
      expect(free).not.toHaveProperty('startedAtMs')
    } finally {
      h.bridge.shutdown()
    }
  })

  it('Claude 自行退出 plan 模式后，下一轮按用户所选重新设置', async () => {
    const h = harness()
    try {
      await h.bridge.open({})
      const send = async (id: string) => {
        request(h, id, 'turn/start', { threadId: 'old-1', input: [{ type: 'text', text: id }], claudePermissionMode: 'plan' })
        await response(h, id)
      }
      await send('first')
      const query = h.queries[0]!
      query.emit({ type: 'system', subtype: 'status', status: null, permissionMode: 'default' })
      query.emit({ type: 'result', subtype: 'success' })
      await until(() => h.bridge.activeTurns === 0)
      await send('second')
      expect(query.permissionChanges).toEqual(['plan'])
    } finally {
      h.bridge.shutdown()
    }
  })
})

describe('Moving running tools to the background for a steer', () => {
  const steer = '00000000-0000-4000-8000-000000000002'
  const bash = { type: 'assistant', parent_tool_use_id: null,
    message: { id: 'reply', content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'pnpm test' } }] } }

  async function runningCommand(h: Harness, move: (id?: string) => Promise<boolean>) {
    const turn = await startedTurn(h)
    const backgroundTasks = vi.fn(move)
    Object.assign(turn.query, { backgroundTasks })
    turn.query.emit(bash)
    await until(() => turn.notes('item/started').length === 1)
    const send = () => call(h, 'steer', 'turn/steer', {
      threadId: turn.threadId, expectedTurnId: turn.turnId, input: [{ type: 'text', text: '补充' }], clientUserMessageId: steer,
    })
    return { ...turn, backgroundTasks, send }
  }

  it('moves the running command only once a steer is waiting', async () => {
    const h = harness()
    try {
      const { backgroundTasks, send, turnId } = await runningCommand(h, async () => true)
      expect(backgroundTasks).not.toHaveBeenCalled()
      expect((await send()).result).toEqual({ turnId })
      expect(backgroundTasks.mock.calls).toEqual([['tool-1']])
    } finally {
      h.bridge.shutdown()
    }
  })

  it('also moves a command that starts while the steer is waiting, but not one that starts after Claude read it', async () => {
    const h = harness()
    try {
      const { query, notes, backgroundTasks, send } = await runningCommand(h, async () => true)
      await send()
      const next = (id: string, extra: Json = {}) => ({ ...bash, ...extra,
        message: { id: `reply-${id}`, content: [{ ...bash.message.content[0], id }] } })
      const started = (count: number) => until(() => notes('item/started').length === count)
      query.emit(next('tool-2'))
      await started(2)
      expect(backgroundTasks.mock.calls.map(([id]) => id)).toContain('tool-2')
      query.emit(next('tool-3', { user_message_uuid: steer }))
      await started(3)
      expect(backgroundTasks.mock.calls.map(([id]) => id)).not.toContain('tool-3')
    } finally {
      h.bridge.shutdown()
    }
  })

  it('retries until the CLI has registered the command, and stops retrying after an interrupt', async () => {
    const h = harness()
    try {
      let accepted = false
      const { query, threadId, backgroundTasks, send } = await runningCommand(h, async () => accepted)
      await send()
      expect(backgroundTasks).toHaveBeenCalledTimes(1)
      accepted = true
      await until(() => backgroundTasks.mock.calls.length === 2)
      accepted = false
      query.emit({ type: 'system', subtype: 'task_started', task_id: 'task', tool_use_id: 'tool-1' })
      await until(() => backgroundTasks.mock.calls.length === 3)
      request(h, 'stop', 'turn/interrupt', { threadId })
      await until(() => query.interrupted === 1)
      await sleep(1200)
      expect(backgroundTasks).toHaveBeenCalledTimes(3)
    } finally {
      h.bridge.shutdown()
    }
  })

  it('still delivers the steer when the CLI refuses to move tools', async () => {
    const h = harness()
    try {
      const { turnId, send, backgroundTasks } = await runningCommand(h, async () => { throw new Error('disabled') })
      expect((await send()).result).toEqual({ turnId })
      await sleep(1200)
      expect(backgroundTasks).toHaveBeenCalledTimes(1)
      expect(h.bridge.activeTurns).toBe(1)
    } finally {
      h.bridge.shutdown()
    }
  })
})
