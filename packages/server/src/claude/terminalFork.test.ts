/**
 * 终端转对话：终端里官方 CLI 用 --session-id <uuid> 建的会话只存在于 SDK 官方会话存储，
 * 从未由桥打开过。核对 thread/list 能列出、thread/fork 能经官方 forkSession 分支，
 * 全程不解析会话 jsonl 内容来合成对话、不启动新 query。
 */
import type { ServerMessage } from '@qn/protocol'
import { describe, expect, it, vi } from 'vitest'
import { ClaudeBridge } from './bridge'
import type { ClaudeSessionReader } from './sessionReader'

type Reply = { id?: string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown }

const TERMINAL_SESSION_ID = '11111111-2222-3333-4444-555555555555'
const BRANCH_ID = '99999999-8888-7777-6666-555555555555'
const CWD = '/work/demo'

function storedSession() {
  return {
    sessionId: TERMINAL_SESSION_ID,
    cwd: CWD,
    summary: '终端里的 Claude 会话',
    lastModified: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
  }
}

async function harness(configDir?: string) {
  const replies: Reply[] = []
  const notes: Reply[] = []
  const reader = {
    listSessions: vi.fn(async () => [storedSession()]),
    getSessionInfo: vi.fn(async (id: string): Promise<unknown> => id === TERMINAL_SESSION_ID ? storedSession() : undefined),
    getSessionMessages: vi.fn(async () => []),
    forkSession: vi.fn(async () => ({ sessionId: BRANCH_ID })),
  } satisfies ClaudeSessionReader
  const query = vi.fn(() => { throw new Error('不应为列出或分支启动对话') })
  const scoped: string[] = []
  const bridge = new ClaudeBridge({
    send: (_clientId, message: ServerMessage) => { if (message.t === 'codex.recv') replies.push(message.msg as Reply) },
    broadcastRecv: (_seq, message) => { notes.push(message as Reply) },
    broadcastEvt: () => undefined,
    log: () => undefined,
  }, {
    deps: { query, ...reader },
    ...(configDir
      ? { sessionReader: (directory: string) => { scoped.push(directory); return reader } }
      : {}),
    resolve: () => ({ path: '/fake/claude', version: '2.1.331' }),
  })
  await bridge.open(configDir ? { claudeConfigDir: configDir } : {})
  const call = async (id: string, method: string, params: Record<string, unknown>) => {
    bridge.handleClientMessage(1, { id, method, params })
    await expect.poll(() => replies.some((reply) => reply.id === id)).toBe(true)
    return replies.find((reply) => reply.id === id)!
  }
  return { bridge, reader, query, scoped, notes, call }
}

describe('Claude 终端会话转对话', () => {
  it('thread/list 能列出只存在于官方会话存储、桥从未打开过的终端会话', async () => {
    const { bridge, reader, query, call } = await harness()
    const reply = await call('list', 'thread/list', { cwd: CWD })
    expect(reply.error).toBeUndefined()
    const data = (reply.result as { data: { id: string; cwd: string }[] }).data
    expect(data.map((item) => item.id)).toContain(TERMINAL_SESSION_ID)
    expect(data.find((item) => item.id === TERMINAL_SESSION_ID)?.cwd).toBe(CWD)
    expect(reader.listSessions).toHaveBeenCalledWith({ dir: CWD })
    expect(query).not.toHaveBeenCalled()
    bridge.shutdown()
  })

  it('thread/fork 经官方 forkSession 按 cwd 分支出可续接的新会话', async () => {
    const { bridge, reader, query, notes, call } = await harness()
    const reply = await call('fork', 'thread/fork', { threadId: TERMINAL_SESSION_ID })
    expect(reply.error).toBeUndefined()
    expect((reply.result as { thread: { id: string; cwd: string } }).thread.id).toBe(BRANCH_ID)
    // 官方 SDK 能力，按会话所在 cwd 查找，不读取会话文件内容来合成对话。
    expect(reader.getSessionInfo).toHaveBeenCalledWith(TERMINAL_SESSION_ID)
    expect(reader.forkSession).toHaveBeenCalledWith(TERMINAL_SESSION_ID, { dir: CWD, upToMessageId: undefined })
    expect(reader.getSessionMessages).toHaveBeenCalledWith(BRANCH_ID, { dir: CWD })
    expect(query).not.toHaveBeenCalled()
    expect(notes.map((note) => note.method)).toContain('thread/started')
    bridge.shutdown()
  })

  it.each([true, false])('分支回报历史里实际使用的模型（excludeTurns=%s）', async (excludeTurns) => {
    const { bridge, reader, call } = await harness()
    const messages = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: '你好' } },
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: '你好' }] } },
      { type: 'user', uuid: 'u2', message: { role: 'user', content: '继续' } },
      { type: 'assistant', uuid: 'a2', message: { role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: '好' }] } },
    ]
    reader.getSessionMessages.mockImplementation((async (id: string) => id === BRANCH_ID ? messages.slice(0, 2) : messages) as never)
    const read = await call('read', 'thread/read', { threadId: TERMINAL_SESSION_ID, includeTurns: true })
    const turns = (read.result as { thread: { turns: { id: string }[] } }).thread.turns
    const reply = await call('fork', 'thread/fork', { threadId: TERMINAL_SESSION_ID, lastTurnId: turns[0]!.id, excludeTurns })
    expect(reply.error).toBeUndefined()
    expect(reply.result).toMatchObject({ model: 'claude-opus-5-5', thread: { model: 'claude-opus-5-5' } })
    bridge.shutdown()
  })

  it('官方会话信息缺少 cwd 时用请求的 cwd 作为 forkSession 的 dir', async () => {
    const { bridge, reader, call } = await harness()
    // SDKSessionInfo.cwd 是可选字段；缺失时不能退化成 daemon 的 process.cwd()。
    reader.getSessionInfo.mockResolvedValue({ sessionId: TERMINAL_SESSION_ID, summary: '终端里的 Claude 会话' })
    const reply = await call('fork-cwd', 'thread/fork', { threadId: TERMINAL_SESSION_ID, cwd: CWD })
    expect(reply.error).toBeUndefined()
    expect(reader.forkSession).toHaveBeenCalledWith(TERMINAL_SESSION_ID, { dir: CWD, upToMessageId: undefined })
    bridge.shutdown()
  })

  it('自定义 CLAUDE_CONFIG_DIR 时经该目录作用域的 SDK reader 查找与分支', async () => {
    const configDir = process.platform === 'win32' ? 'C:\\Users\\u\\claude-cfg' : '/home/u/.claude-cfg'
    const { bridge, reader, scoped, call } = await harness(configDir)
    const listed = await call('list', 'thread/list', { cwd: CWD })
    expect((listed.result as { data: unknown[] }).data).toHaveLength(1)
    const forked = await call('fork', 'thread/fork', { threadId: TERMINAL_SESSION_ID })
    expect(forked.error).toBeUndefined()
    expect(scoped).toContain(configDir)
    expect(reader.forkSession).toHaveBeenCalledWith(TERMINAL_SESSION_ID, { dir: CWD, upToMessageId: undefined })
    bridge.shutdown()
  })
})
