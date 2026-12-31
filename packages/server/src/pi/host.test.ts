import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_CAPABILITIES, COMPACT_INSTRUCTIONS_LIMIT, PI_SESSION_NOTICE_METHOD, PROJECT_TOOL_GUIDE_START, PROMPT_SUGGESTION_METHOD, type ServerMessage } from '@qn/protocol'
import type { AgentHostHub } from '../agentHost'
import { SendModeHistory } from '../sendModeHistory'
import { createPiHost } from './host'
import { PI_REVERT_COMMAND } from './historyRevert'
import { PiRpcProcess, type PiExitInfo, type PiRpcOptions, type RpcRecord } from './rpc'
import type { PiSessionInfo } from './sessions'

interface FakeRpc extends PiRpcProcess {
  emit(record: RpcRecord): void
  dialog(record: RpcRecord): void
}

interface FakeState {
  commands: string[]
  closed: boolean
  cancelSwitch: boolean
  cancelNew: boolean
  rejectThinking?: boolean
  messages: RpcRecord[]
  compact?: () => Promise<RpcRecord>
  handleCommand?: (type: string, payload: RpcRecord) => RpcRecord | Promise<RpcRecord> | undefined
  dialogResponses?: RpcRecord[]
}

function fakeRpc(state: FakeState): FakeRpc {
  const listeners = new Set<(record: RpcRecord) => void>()
  const exitListeners = new Set<(info: PiExitInfo) => void>()
  let onDialog: ((record: RpcRecord) => void) | undefined
  const rpc = {
    running: true,
    pid: 4321,
    start: () => undefined,
    close: () => {
      state.closed = true
      ;(rpc as { running: boolean }).running = false
    },
    forceClose: async () => {
      rpc.close()
      for (const cb of exitListeners) cb({ code: null, signal: 'SIGKILL' })
    },
    command: async (type: string, payload: RpcRecord = {}): Promise<RpcRecord> => {
      state.commands.push(type)
      const custom = state.handleCommand?.(type, payload)
      if (custom) return custom
      switch (type) {
        case 'new_session':
          return { type: 'response', success: true, data: { cancelled: state.cancelNew } }
        case 'get_state':
          return {
            type: 'response',
            success: true,
            data: { sessionId: 'fake-session', sessionFile: '/tmp/fake-session.jsonl' },
          }
        case 'switch_session':
          return { type: 'response', success: true, data: { cancelled: state.cancelSwitch } }
        case 'get_messages':
          return { type: 'response', success: true, data: { messages: state.messages } }
        case 'set_thinking_level':
          return { type: 'response', success: !state.rejectThinking }
        case 'prompt':
          return { type: 'response', success: true, data: { disposition: 'started' } }
        case 'compact':
          return state.compact?.() ?? { type: 'response', success: true }
        default:
          return { type: 'response', success: true, data: {} }
      }
    },
    onEvent: (cb: (record: RpcRecord) => void) => {
      listeners.add(cb)
      return () => {
        listeners.delete(cb)
      }
    },
    onExit: (cb: (info: PiExitInfo) => void) => {
      exitListeners.add(cb)
      return () => { exitListeners.delete(cb) }
    },
    onDialog: (cb: (record: RpcRecord) => void) => {
      onDialog = cb
      return () => undefined
    },
    respondDialog: (response: RpcRecord) => { (state.dialogResponses ??= []).push(response) },
    releaseDialog: () => undefined,
    dialog: (record: RpcRecord) => onDialog?.(record),
    emit: (record: RpcRecord) => {
      for (const cb of [...listeners]) cb(record)
    },
  }
  return rpc as unknown as FakeRpc
}

it('pi 在 prompt 发出前保存快照，使用开场消息关联重建后的轮次', async () => {
  const bind = vi.fn(async (_id: string) => {})
  const prepare = vi.fn(async () => {
    expect(h.state.commands).not.toContain('prompt')
    return { bind }
  })
  const h = harness([], undefined, undefined, { prepare })
  try {
    await h.host.open({})
    h.host.handleClientMessage(1, { id: 1, method: 'thread/start', params: { cwd: '/work' } })
    await flush()
    const { thread } = responseFor(h.sent, 1)?.result as { thread: { id: string } }
    h.host.handleClientMessage(1, { id: 2, method: 'turn/start', params: { threadId: thread.id, input: [{ type: 'text', text: '你好' }] } })
    await flush()
    const { turn } = responseFor(h.sent, 2)?.result as { turn: { id: string } }
    expect(prepare).toHaveBeenCalledWith({ agent: 'pi', cwd: '/work', threadId: thread.id })
    expect(bind).toHaveBeenCalledWith(turn.id + '-user')
  } finally { h.host.shutdown() }
})

function harness(sessions: PiSessionInfo[] = [], stateDir?: string, idleTimeoutMs?: number, checkpoints?: AgentHostHub['checkpoints']) {
  const sent: { clientId: number; msg: ServerMessage }[] = []
  const broadcasts: { seq: number; msg: RpcRecord }[] = []
  const evts: { name: string; payload: Record<string, unknown> }[] = []
  const logs: string[] = []
  const hub: AgentHostHub = {
    sendModes: stateDir ? new SendModeHistory(stateDir, vi.fn()) : undefined,
    checkpoints,
    send: (clientId, msg) => sent.push({ clientId, msg }),
    broadcastRecv: (seq, msg) => broadcasts.push({ seq, msg: msg as RpcRecord }),
    broadcastEvt: (name, payload) => evts.push({ name, payload }),
    log: (message) => logs.push(message),
  }
  const state: FakeState = { commands: [], closed: false, cancelSwitch: false, cancelNew: false, messages: [] }
  let rpc = fakeRpc(state)
  const rpcOptions: PiRpcOptions[] = []
  const host = createPiHost(hub, {
    stateDir,
    idleTimeoutMs,
    resolve: () => ({ command: 'pi', args: [], shell: false, path: 'pi', version: '1.6.1' }),
    listSessions: async () => sessions,
    createRpc: (options) => {
      rpcOptions.push(options)
      rpc = fakeRpc(state)
      return rpc
    },
  })
  return { host, sent, broadcasts, evts, logs, state, rpcOptions, rpc: () => rpc }
}

function responseFor(sent: { msg: ServerMessage }[], id: number): RpcRecord | undefined {
  const frame = sent.find(
    (entry) =>
      entry.msg.t === 'codex.recv' &&
      (entry.msg.msg as { id?: unknown })?.id === id,
  )
  return frame && frame.msg.t === 'codex.recv' ? (frame.msg.msg as RpcRecord) : undefined
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10))
}

describe('PiHost（v2 JSON-RPC 外观）', () => {
  it('双端共用启动时的只读模型结果，正式会话补齐扩展模型并持久缓存', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'qn-pi-models-'))
    const h = harness([], stateDir)
    const restarted = harness([], stateDir)
    const model = { provider: 'test', id: 'model-v2', name: 'Model v2', reasoning: true, input: ['text'] }
    const extensionModel = { provider: 'extension', id: 'model', name: 'Extension model' }
    h.state.handleCommand = (type) => {
      if (type === 'get_available_models') {
        const models = h.rpcOptions.at(-1)?.extraArgs?.includes('--no-extensions') ? [model] : [model, extensionModel]
        return { success: true, data: { models } }
      }
      if (type === 'get_state') return { success: true, data: { sessionId: 'fake-session', model, thinkingLevel: 'high' } }
      if (type === 'get_available_thinking_levels') return { success: true, data: { levels: ['off', 'high'] } }
    }
    try {
      await h.host.open({})
      h.host.handleClientMessage(1, { id: 1, method: 'model/list' })
      h.host.handleClientMessage(2, { id: 2, method: 'model/list' })
      await flush()
      const result = responseFor(h.sent, 1)?.result
      expect(result).toMatchObject({ data: [{ model: 'test/model-v2', isDefault: true, defaultReasoningEffort: 'high' }] })
      expect(responseFor(h.sent, 2)?.result).toEqual(result)
      expect(h.rpcOptions).toHaveLength(1)
      expect(h.rpcOptions[0]?.extraArgs).toEqual(['--no-session', '--no-tools', '--no-extensions', '--offline'])
      expect(h.state.commands).toEqual(['get_available_models', 'get_state', 'get_available_thinking_levels'])
      expect(h.rpc().running).toBe(false)

      h.host.handleClientMessage(2, { id: 3, method: 'model/list' })
      await flush()
      expect(responseFor(h.sent, 3)?.result).toEqual(result)
      expect(h.rpcOptions).toHaveLength(1)

      h.host.handleClientMessage(1, { id: 4, method: 'thread/start', params: { cwd: '/work' } })
      await flush()
      expect(h.broadcasts.some(({ msg }) => msg.method === 'qingcode/models/updated')).toBe(true)
      for (const id of [5, 6]) {
        h.host.handleClientMessage(id - 4, { id, method: 'model/list' })
        await flush()
        expect(responseFor(h.sent, id)?.result).toMatchObject({ data: [{ model: 'test/model-v2' }, { model: 'extension/model' }] })
      }
      expect(h.state.commands.filter((method) => method === 'get_available_models')).toHaveLength(2)

      await restarted.host.open({})
      restarted.host.handleClientMessage(1, { id: 3, method: 'model/list' })
      await flush()
      expect(responseFor(restarted.sent, 3)?.result).toMatchObject({
        data: [
          { model: 'test/model-v2', displayName: 'Model v2', isDefault: true, defaultReasoningEffort: 'high' },
          { model: 'extension/model', displayName: 'Extension model' },
        ],
      })
      expect(restarted.rpcOptions).toHaveLength(0)
    } finally {
      h.host.shutdown()
      restarted.host.shutdown()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('手动刷新模型时重启空闲的 pi 进程，读取到目标机新改的模型配置', async () => {
    const h = harness()
    let input = ['text']
    h.state.handleCommand = (type) => {
      const model = { provider: 'test', id: 'flash', name: 'Flash', input }
      if (type === 'get_available_models') return { success: true, data: { models: [model] } }
      if (type === 'get_state') return { success: true, data: { sessionId: 'fake-session', model, thinkingLevel: 'high' } }
      if (type === 'get_available_thinking_levels') return { success: true, data: { levels: ['off', 'high'] } }
    }
    try {
      await h.host.open({})
      h.host.handleClientMessage(1, { id: 1, method: 'thread/start', params: { cwd: '/work' } })
      await flush()
      const before = h.rpc()
      expect(before.running).toBe(true)
      h.host.handleClientMessage(1, { id: 2, method: 'model/list' })
      await flush()
      expect(responseFor(h.sent, 2)?.result).toMatchObject({ data: [{ inputModalities: ['text'] }] })

      // 用户在目标机改了 models.json：旧进程不会重读，刷新后换新进程。
      input = ['text', 'image']
      const spawned = h.rpcOptions.length
      h.host.handleClientMessage(1, { id: 3, method: 'model/list', params: { refresh: true } })
      await flush()
      expect(responseFor(h.sent, 3)?.result).toMatchObject({ data: [{ inputModalities: ['text', 'image'] }] })
      expect(before.running).toBe(false)
      expect(h.rpcOptions.length).toBe(spawned + 1)
      expect(h.rpc().running).toBe(true)
    } finally {
      h.host.shutdown()
    }
  })

  it('模型和推理强度发生变化后，下次读取立即使用新配置', async () => {
    const h = harness()
    const first = { provider: 'test', id: 'first', reasoning: true }
    const second = { provider: 'test', id: 'second', reasoning: true }
    let model = first
    let thinkingLevel = 'high'
    h.state.handleCommand = (method, params) => {
      if (method === 'get_available_models') return { success: true, data: { models: [first, second] } }
      if (method === 'get_state') return { success: true, data: { sessionId: 'fake-session', model, thinkingLevel } }
      if (method === 'get_available_thinking_levels') return { success: true, data: { levels: ['off', 'low', 'high'] } }
      if (method === 'set_model') model = second
      if (method === 'set_thinking_level') thinkingLevel = String(params.level)
    }
    try {
      await h.host.open({})
      h.host.handleClientMessage(1, { id: 1, method: 'thread/start', params: { cwd: '/work' } })
      await flush()
      expect(h.state.commands.filter((method) => method === 'get_available_models')).toHaveLength(1)
      h.host.handleClientMessage(1, { id: 2, method: 'turn/start', params: {
        threadId: 'fake-session', model: 'test/second', effort: 'low', input: [{ type: 'text', text: '继续', text_elements: [] }],
      } })
      await flush()
      expect(responseFor(h.sent, 2)?.result).toMatchObject({ turn: { status: 'inProgress' } })
      h.host.handleClientMessage(2, { id: 3, method: 'model/list' })
      await flush()
      expect(responseFor(h.sent, 3)?.result).toMatchObject({ data: [
        { model: 'test/first', isDefault: false },
        { model: 'test/second', isDefault: true, defaultReasoningEffort: 'low' },
      ] })
      expect(h.state.commands.filter((method) => method === 'get_available_models')).toHaveLength(2)

      h.rpc().emit({ type: 'agent_settled', aborted: false })
      h.host.handleClientMessage(1, { id: 4, method: 'turn/start', params: {
        threadId: 'fake-session', input: [{ type: 'text', text: '/switch-model', text_elements: [] }],
      } })
      await flush()
      h.host.handleClientMessage(2, { id: 5, method: 'model/list' })
      await flush()
      expect(responseFor(h.sent, 5)?.result).toEqual(responseFor(h.sent, 3)?.result)
      model = first
      h.rpc().emit({ type: 'agent_settled', aborted: false })
      h.host.handleClientMessage(2, { id: 6, method: 'model/list' })
      await flush()
      expect(responseFor(h.sent, 6)?.result).toMatchObject({ data: [
        { model: 'test/first', isDefault: true }, { model: 'test/second', isDefault: false },
      ] })

      thinkingLevel = 'high'
      h.rpc().emit({ type: 'thinking_level_changed', level: 'high' })
      h.host.handleClientMessage(2, { id: 7, method: 'model/list' })
      await flush()
      expect(responseFor(h.sent, 7)?.result).toMatchObject({ data: [
        { model: 'test/first', isDefault: true, defaultReasoningEffort: 'high' },
        { model: 'test/second', isDefault: false },
      ] })
      expect(h.state.commands.filter((method) => method === 'get_available_models')).toHaveLength(5)
    } finally {
      h.host.shutdown()
    }
  })

  it('pi 扩展建议在轮次成功结束后同步给客户端和历史', async () => {
    const threadId = 'fake-session'
    const sessions = [{ meta: { id: threadId, cwd: '/work' }, sessionFile: '/tmp/fake-session.jsonl' }]
    const { host, sent, broadcasts, rpc, state } = harness(sessions)
    const user = { role: 'user', content: '检查配置', timestamp: 100 }
    const assistant = { role: 'assistant', content: [{ type: 'text', text: '已检查' }], stopReason: 'stop' }
    const edit = (text: string) => rpc().emit({ type: 'extension_ui_request', id: 'edit', method: 'set_editor_text', text })
    const request = (id: number, method: string, params: RpcRecord = {}) => host.handleClientMessage(1, {
      id, method, params: { threadId, ...params },
    })
    const suggestions = () => broadcasts.filter(({ msg }) => msg.method === PROMPT_SUGGESTION_METHOD)
    try {
      await host.open({})
      request(1, 'turn/start', { input: [{ type: 'text', text: user.content }] })
      await flush()
      const turnId = (responseFor(sent, 1)?.result as { turn: { id: string } }).turn.id
      rpc().emit({ type: 'agent_start' })
      rpc().emit({ type: 'message_start', message: user })
      rpc().emit({ type: 'message_end', message: assistant })
      state.messages = [user, assistant]
      edit('运行中收到的填词')
      rpc().emit({ type: 'agent_end', willRetry: false })
      edit(' 继续跑测试 ')
      expect(suggestions()).toHaveLength(0)
      rpc().emit({ type: 'agent_settled', aborted: false })
      const done = broadcasts.find(({ msg }) => msg.method === 'turn/completed')!
      expect(suggestions()[0]?.seq).toBeGreaterThan(done.seq)
      expect(suggestions()[0]?.msg.params).toEqual({ threadId, turnId, suggestion: '继续跑测试' })

      edit('查看测试覆盖率')
      expect(suggestions().at(-1)?.msg.params).toEqual({ threadId, turnId, suggestion: '查看测试覆盖率' })
      request(2, 'thread/turns/list', { itemsView: 'full' })
      await flush()
      expect(responseFor(sent, 2)?.result).toMatchObject({ data: [{
        status: 'completed', promptSuggestionTurnId: turnId, promptSuggestion: '查看测试覆盖率',
      }] })

      request(3, 'turn/start', { input: [{ type: 'text', text: '新的问题' }] })
      await flush()
      rpc().emit({ type: 'agent_start' })
      rpc().emit({ type: 'agent_end', willRetry: false })
      edit('中断前收到的填词')
      rpc().emit({ type: 'agent_settled', aborted: true })
      edit('中断后收到的填词')
      expect(suggestions()).toHaveLength(2)
      request(4, 'thread/read')
      await flush()
      expect(JSON.stringify(responseFor(sent, 4)?.result)).not.toContain('promptSuggestion')
      expect(state.dialogResponses).toBeUndefined()
    } finally {
      host.shutdown()
    }
  })

  it('通过原生 steer 传递图片，只有 pi 开始处理引导时才写入当前轮次', async () => {
    const threadId = 'fake-session'
    const stateDir = mkdtempSync(join(tmpdir(), 'qn-pi-steering-'))
    const sessions = [
      { meta: { id: threadId, cwd: '/work' }, sessionFile: '/tmp/fake-session.jsonl' },
    ]
    const { host, sent, broadcasts, rpc, state } = harness(sessions, stateDir)
    const restarted = harness(sessions, stateDir)
    const initial = { role: 'user', content: '第一条', timestamp: 100 }
    const supplement = { role: 'user', content: [
      { type: 'text', text: '看图' }, { type: 'image', mimeType: 'image/png', data: 'QUJD' },
    ], timestamp: 101 }
    const input = [{ type: 'text', text: '看图', text_elements: [] }, { type: 'image', url: 'data:image/png;base64,QUJD' }]
    state.handleCommand = (type, payload) => {
      if (type !== 'steer') return undefined
      expect(payload).toEqual({ message: '看图', images: [supplement.content[1]] })
      return { success: true, data: { disposition: 'queued' } }
    }
    const request = (id: number, method: string, params: RpcRecord) => host.handleClientMessage(1, {
      id, method, params: { threadId, ...params },
    })
    const echoes = () => broadcasts.filter(({ msg }) => msg.method === 'item/completed')
    try {
      await host.open({})
      request(1, 'turn/start', { input: [{ type: 'text', text: '第一条' }], clientUserMessageId: 'inserted', qingcodeInsert: true })
      await flush()
      const turnId = (responseFor(sent, 1)?.result as { turn: { id: string } }).turn.id
      rpc().emit({ type: 'message_start', message: initial })
      request(2, 'turn/steer', { expectedTurnId: 'stale', input })
      await flush()
      expect(responseFor(sent, 2)?.error).toMatchObject({ code: -32602 })
      expect(state.commands).not.toContain('steer')

      request(3, 'turn/steer', { expectedTurnId: turnId, input, clientUserMessageId: 'steered-image' })
      await flush()
      expect(responseFor(sent, 3)?.result).toEqual({ turnId })
      expect(echoes()).toHaveLength(0)
      rpc().emit({ type: 'message_start', message: supplement })
      expect(echoes()[0]?.msg.params).toMatchObject({ turnId, item: {
        clientId: 'steered-image', steering: 'currentTurn', content: expect.arrayContaining(input),
      } })
      rpc().emit({ type: 'agent_settled' })
      expect(host.activeTurns).toBe(0)

      restarted.state.messages.push(initial, supplement)
      await restarted.host.open({})
      restarted.host.handleClientMessage(1, { id: 4, method: 'thread/read', params: { threadId } })
      await flush()
      expect(responseFor(restarted.sent, 4)?.result).toMatchObject({ thread: { turns: [{ items: [
        { type: 'userMessage', clientId: 'inserted', sendMode: 'insert' }, { clientId: 'steered-image', steering: 'currentTurn' },
      ] }] } })
    } finally {
      host.shutdown()
      restarted.host.shutdown()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it.each([0, 2])('从第 %i 条 pi 消息回退时保留原会话及所选边界之前的历史', async (index) => {
    const threadId = 'fake-session'
    const stateDir = mkdtempSync(join(tmpdir(), 'qn-pi-revise-'))
    const { host, sent, state, rpcOptions } = harness([
      { meta: { id: threadId, cwd: '/work' }, sessionFile: '/tmp/fake-session.jsonl' },
    ], stateDir)
    const messages = [
      { role: 'user', content: '问题一', timestamp: 1000 },
      { role: 'assistant', content: [{ type: 'text', text: '回答一' }], timestamp: 2000 },
      { role: 'user', content: '问题二', timestamp: 3000 },
      { role: 'assistant', content: [{ type: 'text', text: '回答二' }], timestamp: 4000 },
    ]
    const entries = messages.map((message, i) => ({
      type: 'message', id: `abc${i}`, parentId: i ? `abc${i - 1}` : null, message,
    }))
    let reverted = false
    state.messages = messages
    state.handleCommand = (type, params) => {
      if (type === 'get_commands') return { success: true, data: { commands: [{ name: PI_REVERT_COMMAND }] } }
      if (type === 'get_entries') return { success: true, data: {
        leafId: params.since ? 'cut' : 'abc3',
        entries: params.since && reverted
          ? [{ id: 'cut', type: 'custom', customType: PI_REVERT_COMMAND, data: { entryId: `abc${index}` } }] : entries,
      } }
      if (type === 'prompt' && params.message === `/${PI_REVERT_COMMAND} abc${index}`) {
        state.messages = messages.slice(0, index)
        reverted = true
        return { success: true, data: { disposition: 'handled' } }
      }
    }
    try {
      await host.open({})
      host.handleClientMessage(1, { id: 1, method: 'thread/revert', params: { threadId, beforeTurnId: `turn-${threadId}-${index}` } })
      await flush()
      expect(rpcOptions.some((options) => options.extraArgs?.includes('--extension'))).toBe(true)
      expect(responseFor(sent, 1)?.result).toMatchObject({ thread: { id: threadId } })
      host.handleClientMessage(1, { id: 2, method: 'thread/read', params: { threadId, includeTurns: true } })
      await flush()
      const result = responseFor(sent, 2)?.result as { thread: { turns: unknown[] } }
      expect(result.thread.turns).toHaveLength(index / 2)
      expect(state.commands).not.toContain('fork')
      expect(state.commands).not.toContain('new_session')
    } finally {
      host.shutdown()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it.each([
    ['turn-fake-session-0', 'fork', { entryId: 'entry-2' }, '回答一'],
    ['turn-fake-session-2', 'clone', {}, '回答二'],
  ] as const)('按 %s 创建并加载 pi 分支', async (turnId, command, payload, reply) => {
    const threadId = 'fake-session'
    const { host, sent, state, rpcOptions } = harness([
      { meta: { id: threadId, cwd: '/work' }, sessionFile: '/tmp/fake-session.jsonl' },
    ])
    const messages = [
      { role: 'user', content: '问题一', timestamp: 1000 },
      { role: 'assistant', content: [{ type: 'text', text: '回答一' }], timestamp: 2000 },
      { role: 'user', content: '问题二', timestamp: 3000 },
      { role: 'assistant', content: [{ type: 'text', text: '回答二' }], timestamp: 4000 },
    ]
    let branch = false
    state.messages = messages
    state.handleCommand = (type, args) => {
      if (type === 'get_entries') {
        const active = messages.map((message, index) => ({
          type: 'message', id: `entry-${index}`, parentId: index ? `entry-${index - 1}` : null, message,
        }))
        return { success: true, data: {
          leafId: 'entry-3',
          entries: [...active, { id: 'abandoned', parentId: 'entry-1', type: 'message', message: messages[2] }],
        } }
      }
      if (type === command) {
        expect(args).toEqual(payload)
        branch = true
        state.messages = type === 'fork' ? messages.slice(0, 2) : messages
        return { success: true }
      }
      if (type === 'get_state' && branch) {
        return { success: true, data: { sessionId: 'pi-branch', sessionFile: '/tmp/pi-branch.jsonl' } }
      }
    }
    try {
      await host.open({})
      host.handleClientMessage(1, { id: 1, method: 'thread/fork', params: { threadId, lastTurnId: turnId } })
      await flush()
      expect(branch).toBe(true)
      expect(responseFor(sent, 1)?.result).toMatchObject({ thread: { id: 'pi-branch' } })
      const result = responseFor(sent, 1)?.result as { thread: { turns: { items: RpcRecord[] }[] } }
      expect(result.thread.turns.at(-1)?.items.at(-1)).toMatchObject({ text: reply })
      expect(state.commands).not.toContain('prompt')
      expect(state.closed).toBe(true)
      expect(rpcOptions).toHaveLength(1)
    } finally {
      host.shutdown()
    }
  })

  it('拒绝临时分支，不改建持久分支', async () => {
    const { host, sent, rpcOptions } = harness([
      { meta: { id: 'fake-session', cwd: '/work' }, sessionFile: '/tmp/fake-session.jsonl' },
    ])
    try {
      await host.open({})
      host.handleClientMessage(1, { id: 1, method: 'thread/fork', params: { threadId: 'fake-session', ephemeral: true } })
      await flush()
      expect(responseFor(sent, 1)?.error).toMatchObject({ code: -32601 })
      expect(rpcOptions).toHaveLength(0)
    } finally {
      host.shutdown()
    }
  })

  it('pi 运行时可克隆已保存的历史，指定轮次时仍须选择已结束的一轮', async () => {
    const threadId = 'fake-session'
    const { host, sent, rpc, state } = harness([
      { meta: { id: threadId, cwd: '/work' }, sessionFile: '/tmp/fake-session.jsonl' },
    ])
    const activeUser = { role: 'user', content: '正在运行', timestamp: 3000 }
    state.messages = [
      { role: 'user', content: '已结束', timestamp: 1000 },
      { role: 'assistant', content: [{ type: 'text', text: '回答' }], timestamp: 2000 },
      activeUser,
      { role: 'assistant', content: [], stopReason: 'toolUse', timestamp: 4000 },
    ]
    try {
      await host.open({})
      host.handleClientMessage(1, {
        id: 1, method: 'turn/start', params: { threadId, input: [{ type: 'text', text: '正在运行' }] },
      })
      await flush()
      const { turn } = responseFor(sent, 1)?.result as { turn: { id: string } }
      rpc().emit({ type: 'message_start', message: activeUser })
      host.handleClientMessage(1, {
        id: 2, method: 'thread/turns/list', params: { threadId, sortDirection: 'desc', itemsView: 'notLoaded' },
      })
      await flush()
      expect(responseFor(sent, 2)?.result).toMatchObject({ data: [
        { id: turn.id, status: 'inProgress' }, { id: 'turn-fake-session-0', status: 'completed' },
      ] })

      host.handleClientMessage(1, { id: 3, method: 'thread/fork', params: { threadId, lastTurnId: 'turn-fake-session-2' } })
      await flush()
      expect(responseFor(sent, 3)?.error).toMatchObject({ code: -32602 })
      expect(state.commands).not.toContain('clone')

      let branchId: string | undefined
      state.handleCommand = (type, payload) => {
        if (type === 'switch_session') branchId = undefined
        if (type === 'get_entries') return { success: true, data: {
          leafId: 'active', entries: [{ id: 'active', type: 'message', message: activeUser }],
        } }
        if (type === 'fork') {
          expect(payload).toEqual({ entryId: 'active' })
          branchId = 'pi-branch'
          return { success: true }
        }
        if (type === 'clone') {
          branchId = 'pi-clone'
          return { success: true }
        }
        if (type === 'get_state' && branchId) {
          return { success: true, data: { sessionId: branchId, sessionFile: `/tmp/${branchId}.jsonl` } }
        }
      }
      host.handleClientMessage(1, {
        id: 4, method: 'thread/fork', params: { threadId, lastTurnId: 'turn-fake-session-0', excludeTurns: true },
      })
      await flush()
      expect(responseFor(sent, 4)?.result).toMatchObject({ thread: { id: 'pi-branch', turns: [] } })
      host.handleClientMessage(1, { id: 5, method: 'thread/fork', params: { threadId, excludeTurns: true } })
      await flush()
      expect(state.commands).toContain('clone')
      expect(responseFor(sent, 5)?.result).toMatchObject({ thread: { id: 'pi-clone', turns: [] } })
      expect(host.activeTurns).toBe(1)
    } finally {
      host.shutdown()
    }
  })

  it('实时回显和 get_messages 识别同一次带图提交，其他相同内容保持独立', async () => {
    const threadId = 'fake-session'
    const { host, sent, broadcasts, rpc, state } = harness([
      { meta: { id: threadId, cwd: '/work' }, sessionFile: '/tmp/fake-session.jsonl' },
    ])
    const clientId = 'client-send'
    const input = [
      { type: 'text', text: '看图', text_elements: [] },
      { type: 'image', url: 'data:image/png;base64,QUJD' },
    ]
    const content = [
      { type: 'text', text: '看图' },
      { type: 'image', mimeType: 'image/png', data: 'QUJD' },
    ]
    try {
      await host.open({})
      host.handleClientMessage(1, {
        id: 1, method: 'turn/start', params: { threadId, input, clientUserMessageId: clientId },
      })
      await flush()
      const echo = { type: 'userMessage', id: expect.any(String), clientId, content: expect.arrayContaining(input) }
      const result = responseFor(sent, 1)?.result as { turn: { id: string; items: RpcRecord[] } }
      expect(result).toMatchObject({ turn: { items: [echo] } })
      expect(broadcasts.find(({ msg }) => msg.method === 'turn/started')?.msg.params)
        .toMatchObject({ turn: { items: [echo] } })
      const message = { role: 'user', content, timestamp: 20 }
      rpc().emit({ type: 'message_start', message })
      state.messages = [{ ...message, timestamp: 10 }, message]
      host.handleClientMessage(2, { id: 2, method: 'thread/read', params: { threadId } })
      await flush()
      expect(responseFor(sent, 2)?.result).toMatchObject({
        thread: { turns: [
          { items: [{ ...echo, id: 'turn-fake-session-0-user', clientId: null }] },
          { id: result.turn.id, status: 'inProgress', items: [{ ...echo, id: result.turn.items[0]?.id }] },
        ] },
      })
      rpc().emit({ type: 'agent_settled' })
      host.handleClientMessage(2, { id: 3, method: 'thread/read', params: { threadId } })
      await flush()
      expect(responseFor(sent, 3)?.result).toMatchObject({
        thread: { turns: [
          { status: 'completed', items: [{ ...echo, id: 'turn-fake-session-0-user', clientId: null }] },
          { status: 'completed', items: [{ ...echo, id: result.turn.items[0]?.id }] },
        ] },
      })
    } finally {
      host.shutdown()
    }
  })

  it('手动压缩使用 pi RPC，等待期间拒绝重复压缩并播报结果', async () => {
    const threadId = 'fake-session'
    const { host, sent, broadcasts, state } = harness([
      { meta: { id: threadId, cwd: '/work' }, sessionFile: '/tmp/fake-session.jsonl' },
    ])
    let finish!: (response: RpcRecord) => void
    const compactPayloads: RpcRecord[] = []
    state.handleCommand = (type, payload) => {
      if (type === 'compact') compactPayloads.push(payload)
      return undefined
    }
    state.compact = () => new Promise((resolve) => { finish = resolve })
    try {
      await host.open({})
      host.handleClientMessage(1, { id: 0, method: 'thread/compact/start', params: { threadId, instructions: 'x'.repeat(COMPACT_INSTRUCTIONS_LIMIT + 1) } })
      host.handleClientMessage(1, { id: 1, method: 'thread/compact/start', params: { threadId, instructions: '  保留测试结论  ' } })
      await flush()
      expect(responseFor(sent, 0)?.error).toMatchObject({ code: -32602 })
      expect(responseFor(sent, 1)?.result).toEqual({})
      expect(state.commands).toEqual(['switch_session', 'get_state', 'get_available_models', 'compact'])
      expect(compactPayloads).toEqual([{ customInstructions: '保留测试结论' }])
      expect(host.activeTurns).toBe(1)
      host.handleClientMessage(2, { id: 2, method: 'thread/compact/start', params: { threadId } })
      await flush()
      expect(responseFor(sent, 2)?.error).toMatchObject({ code: -32602 })
      finish({ type: 'response', success: false, error: '上下文太短' })
      await flush()
      expect(host.activeTurns).toBe(0)
      expect(broadcasts.map(({ msg }) => msg)).toContainEqual(expect.objectContaining({
        method: 'turn/completed', params: expect.objectContaining({
          threadId, turn: expect.objectContaining({ status: 'failed', items: [expect.objectContaining({
            type: 'contextCompaction', status: 'failed',
          })] }),
        }),
      }))
    } finally {
      host.shutdown()
    }
  })

  it('仅从空闲会话已注册的 /mcp 命令读取状态，文本脱敏且不进入消息流', async () => {
    const h = harness()
    const threadId = 'fake-session'
    let supported = false
    let ran = 0
    h.state.handleCommand = (type, payload) => {
      if (type === 'get_commands') return { success: true, data: { commands: [
        { name: 'mcp', source: supported ? 'extension' : 'prompt' },
      ] } }
      if (type === 'prompt' && payload.message === '/mcp') {
        ran++
        h.rpc().emit({ type: 'extension_ui_request', method: 'notify', message: 'docs: connected\ntoken=synthetic-test' })
        return { success: true, data: { disposition: 'handled' } }
      }
    }
    const read = (id: number) => h.host.handleClientMessage(1, { id, method: 'qingcode/mcp/status', params: { threadId } })
    try {
      await h.host.open({})
      read(1)
      h.host.handleClientMessage(1, { id: 2, method: 'thread/start', params: { cwd: '/work' } })
      await flush()
      expect(responseFor(h.sent, 1)?.result).toEqual({ available: false, reason: 'no-session' })

      read(3)
      await flush()
      expect(responseFor(h.sent, 3)?.result).toEqual({ available: false, reason: 'unsupported' })
      expect(ran).toBe(0)

      supported = true
      read(4)
      read(5)
      await flush()
      expect(ran).toBe(1)
      expect(responseFor(h.sent, 4)?.result).toEqual({ available: true, statusText: 'docs: connected\ntoken=[redacted]' })
      expect(responseFor(h.sent, 5)?.result).toEqual(responseFor(h.sent, 4)?.result)
      expect(h.broadcasts.some(({ msg }) => msg.method === PI_SESSION_NOTICE_METHOD)).toBe(false)
      expect(h.host.activeTurns).toBe(0)
    } finally {
      h.host.shutdown()
    }
  })

  it('pi 扩展状态与组件按键更新，读取会话能恢复快照', async () => {
    const h = harness()
    const threadId = 'fake-session'
    try {
      await h.host.open({})
      h.host.handleClientMessage(1, { id: 1, method: 'thread/start', params: { cwd: '/work' } })
      await flush()
      const emit = (event: RpcRecord) => h.rpc().emit({ type: 'extension_ui_request', ...event })
      emit({ method: 'setStatus', statusKey: 'mcp', statusText: '连接中' })
      emit({ method: 'setStatus', statusKey: 'mcp', statusText: '已连接' })
      emit({ method: 'setWidget', widgetKey: 'tests', widgetLines: ['第 1 行', '第 2 行'] })
      emit({ method: 'setWidget', widgetKey: 'tests', widgetPlacement: 'belowEditor', widgetLines: ['测试通过'] })
      const snapshot = { status: ['已连接'], above: [], below: ['测试通过'] }
      expect(h.broadcasts.at(-1)?.msg.params).toMatchObject({ kind: 'extensionUi', snapshot })
      h.host.handleClientMessage(1, { id: 2, method: 'thread/read', params: { threadId, includeTurns: false } })
      await flush()
      expect(responseFor(h.sent, 2)?.result).toMatchObject({ thread: { piExtensionUi: snapshot } })
      emit({ method: 'setStatus', statusKey: 'mcp' })
      emit({ method: 'setWidget', widgetKey: 'tests' })
      expect(h.broadcasts.at(-1)?.msg.params).toMatchObject({ snapshot: { status: [], above: [], below: [] } })
    } finally {
      h.host.shutdown()
    }
  })

  it('显示 pi MCP 通知和原生重试，结算时单独上报会话用量', async () => {
    const h = harness()
    const threadId = 'fake-session'
    h.state.handleCommand = (type) => {
      if (type === 'new_session') {
        h.rpc().emit({ type: 'extension_ui_request', id: 'startup', method: 'notify', message: 'MCP 等待准备' })
        return { success: true }
      }
      if (type === 'get_session_stats') return { success: true, data: {
        tokens: { input: 20, output: 2, cacheRead: 5, cacheWrite: 3, total: 30 }, cost: 0.012,
      } }
    }
    try {
      await h.host.open({})
      h.host.handleClientMessage(1, { id: 1, method: 'thread/start', params: { cwd: '/work' } })
      await flush()
      expect(responseFor(h.sent, 1)?.result).toMatchObject({ thread: { id: threadId, compactInstructions: true } })
      h.rpc().emit({ type: 'extension_ui_request', id: 'notice', method: 'notify', notifyType: 'warning',
        message: 'MCP 连接异常\nhttps://root:password@host.test/callback?code=raw-code#raw-fragment token=raw-token' })
      expect(h.host.activeTurns).toBe(0)
      h.rpc().emit({ type: 'agent_start' })
      const diagnostic = '暂时限流\n' + 'a'.repeat(8192)
      h.rpc().emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 2, delayMs: 1000,
        errorMessage: diagnostic + '\nrequest_id=req-123 token=raw-token' })
      h.rpc().emit({ type: 'auto_retry_end', success: true })
      h.rpc().emit({ type: 'agent_settled' })
      await flush()

      const notices = h.broadcasts.filter(({ msg }) => msg.method === PI_SESSION_NOTICE_METHOD).map(({ msg }) => msg.params)
      expect(notices).toMatchObject([
        { threadId, text: 'MCP 等待准备' },
        { threadId, tone: 'warning', text: 'MCP 连接异常\nhttps://host.test/callback token=[redacted]' },
        { threadId, kind: 'retry', attempt: 1, maxAttempts: 2, delayMs: 1000,
          text: diagnostic + '\nrequest_id=req-123 token=[redacted]' },
        { threadId, kind: 'retryRecovered' },
      ])
      expect(h.broadcasts.find(({ msg }) => msg.method === 'thread/tokenUsage/updated')?.msg.params).toMatchObject({
        threadId, tokenUsage: { sessionUsage: { totalTokens: 30, inputTokens: 28, outputTokens: 2,
          cachedInputTokens: 5, cacheWriteInputTokens: 3, estimatedCostUsd: 0.012 } },
      })
    } finally {
      h.host.shutdown()
    }
  })

  it('pi 频繁结束轮次时合并会话统计，两分钟后补读最新一轮', async () => {
    const h = harness()
    let total = 10
    h.state.handleCommand = (type) => type === 'get_session_stats'
      ? { success: true, data: { tokens: { total } } } : undefined
    await h.host.open({})
    h.host.handleClientMessage(1, { id: 1, method: 'thread/start', params: { cwd: '/work' } })
    await flush()
    const settle = () => {
      h.rpc().emit({ type: 'agent_start' })
      h.rpc().emit({ type: 'agent_settled' })
    }
    const reads = () => h.state.commands.filter((command) => command === 'get_session_stats')

    vi.useFakeTimers()
    try {
      settle()
      await vi.advanceTimersByTimeAsync(0)
      expect(reads()).toHaveLength(1)
      total = 20
      settle()
      total = 30
      settle()
      await vi.advanceTimersByTimeAsync(119_999)
      expect(reads()).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(reads()).toHaveLength(2)
      const completed = h.broadcasts.filter(({ msg }) => msg.method === 'turn/completed').at(-1)?.msg.params as RpcRecord
      const lastId = (completed.turn as RpcRecord).id
      expect(h.broadcasts.at(-1)?.msg).toMatchObject({
        method: 'thread/tokenUsage/updated',
        params: { turnId: lastId, tokenUsage: { sessionUsage: { totalTokens: 30 } } },
      })
    } finally {
      h.host.shutdown()
      vi.useRealTimers()
    }
  })

  it('previews only the final pi branch reply without starting RPC or scanning past a rewind', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qn-pi-preview-'))
    const sessionFile = join(root, 'history.jsonl')
    const threadId = 'fake-session'
    const { host, sent, rpcOptions } = harness([{ meta: { id: threadId, cwd: '/work' }, sessionFile }])
    const lines = [{ type: 'session', id: threadId }, { type: 'message', message: { role: 'user', content: 'x'.repeat(200_000) } },
      { type: 'message', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Saved reply' }] } }]
    const preview = async (id: number, rows: unknown[]) => {
      writeFileSync(sessionFile, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
      host.handleClientMessage(1, { id, method: 'qingcode/history/preview', params: { threadId } })
      await vi.waitFor(() => expect(responseFor(sent, id)).toBeDefined())
      return responseFor(sent, id)?.result
    }
    try {
      await host.open({})
      host.handleClientMessage(1, { id: 1, method: 'thread/list', params: {} })
      await vi.waitFor(() => expect(responseFor(sent, 1)).toBeDefined())
      expect(await preview(2, lines)).toMatchObject({ data: [{ items: [{ text: 'Saved reply' }] }] })
      expect(await preview(3, [...lines, { type: 'custom', customType: PI_REVERT_COMMAND }])).toEqual({ data: [] })
      expect(await preview(4, [{ type: 'session', id: 'other' }, ...lines.slice(1)])).toEqual({ data: [] })
      expect(rpcOptions).toHaveLength(0)
    } finally {
      host.shutdown()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('只读元数据不开进程，历史分页复用 get_messages 快照', async () => {
    const threadId = 'fake-session'
    const { host, sent, state, rpcOptions } = harness([
      { meta: { id: threadId, cwd: '/work' }, sessionFile: '/tmp/fake-session.jsonl' },
    ])
    state.messages = [0, 1, 2].flatMap((index) => [
      { role: 'user', content: `问题 ${index}` },
      { role: 'assistant', content: [{ type: 'text', text: `回答 ${index}` }] },
    ])
    await host.open({})
    host.handleClientMessage(1, { id: 1, method: 'thread/read', params: { threadId, includeTurns: false } })
    await flush()
    expect(responseFor(sent, 1)?.result).toMatchObject({
      thread: { id: threadId, historyMode: 'paginated', turns: [] },
    })
    expect(rpcOptions).toHaveLength(0)

    const params = { threadId, sortDirection: 'desc', itemsView: 'full', limit: 1 }
    host.handleClientMessage(1, { id: 2, method: 'thread/turns/list', params })
    await flush()
    const latest = responseFor(sent, 2)?.result as RpcRecord
    expect(latest).toMatchObject({
      data: [{ id: 'turn-fake-session-4', items: [{ type: 'userMessage' }, { type: 'agentMessage', text: '回答 2' }] }],
      nextCursor: expect.any(String),
    })
    host.handleClientMessage(1, { id: 3, method: 'thread/turns/list', params: { ...params, cursor: latest.nextCursor } })
    await flush()
    expect(responseFor(sent, 3)?.result).toMatchObject({
      data: [{ id: 'turn-fake-session-2' }],
      nextCursor: expect.any(String),
    })
    expect(state.commands).toEqual(['switch_session', 'get_state', 'get_available_models', 'get_messages', 'get_session_stats'])
    host.shutdown()
  })

  it('codex.open 返回 initialize:null、agentVersion 与 capabilities', async () => {
    const { host, state } = harness()
    const opened = await host.open({})
    expect(opened.initialize).toBeNull()
    expect(opened.agentVersion).toBe('1.6.1')
    expect(opened.lastSeq).toBe(0)
    expect((opened as { capabilities?: unknown }).capabilities).toEqual(AGENT_CAPABILITIES.pi)
    // 打开阶段只做 --version 探测，不开会话、不发 prompt。
    expect(state.commands).toEqual([])
    expect(host.status()).toMatchObject({ running: true, activeTurns: 0 })
  })

  it('thread/start → turn/start → 事件 → turn/completed，且广播带 seq', async () => {
    const { host, sent, broadcasts, rpc } = harness([
      { meta: { id: 'fake-session', cwd: '/work' }, sessionFile: '/tmp/fake-session.jsonl' },
    ])
    await host.open({})
    host.handleClientMessage(1, { id: 1, method: 'thread/start', params: { cwd: '/work' } })
    await flush()
    const started = responseFor(sent, 1)
    const threadId = ((started?.result as { thread?: { id?: string } })?.thread?.id) ?? ''
    expect(threadId).toBe('fake-session')
    expect((started?.result as { approvalPolicy?: string })?.approvalPolicy).toBe('never')

    host.handleClientMessage(1, {
      id: 2,
      method: 'turn/start',
      params: { threadId, input: [{ type: 'text', text: '你好', text_elements: [] }] },
    })
    await flush()
    expect(broadcasts.some((entry) => entry.msg.method === 'turn/started')).toBe(true)
    expect(host.activeTurns).toBe(1)
    host.handleClientMessage(2, { id: 10, method: 'thread/list', params: { cwd: '/work' } })
    host.handleClientMessage(2, { id: 11, method: 'thread/read', params: { threadId } })
    await flush()
    expect(responseFor(sent, 10)?.result).toMatchObject({ data: [{ id: threadId, status: { type: 'active', activeFlags: [] } }] })
    expect(responseFor(sent, 11)?.result).toMatchObject({
      thread: { status: { type: 'active', activeFlags: [] }, turns: [{ status: 'inProgress' }] },
    })

    rpc().emit({ type: 'message_start', message: { role: 'assistant', content: [] } })
    rpc().emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_start', contentIndex: 0 },
    })
    rpc().emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '你好' },
    })
    rpc().emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: '你好' },
    })
    rpc().emit({ type: 'agent_settled', aborted: false })

    expect(broadcasts.some((entry) => entry.msg.method === 'item/agentMessage/delta')).toBe(true)
    const completed = broadcasts.find((entry) => entry.msg.method === 'turn/completed')
    expect((completed?.msg.params as { turn?: { status?: string } })?.turn?.status).toBe('completed')
    expect(host.activeTurns).toBe(0)
    expect(broadcasts.every((entry) => typeof entry.seq === 'number' && entry.seq > 0)).toBe(true)
  })

  it('不支持的 v2 方法返回 -32601，且不生成审批请求', async () => {
    const { host, sent, broadcasts } = harness()
    await host.open({})
    host.handleClientMessage(1, { id: 9, method: 'account/rateLimits/read', params: {} })
    await flush()
    expect((responseFor(sent, 9)?.error as { code?: number })?.code).toBe(-32601)
    expect(broadcasts.some((entry) => String(entry.msg.method).includes('requestApproval'))).toBe(false)
  })

  it('思考档切换失败不发送 prompt，重试保留已切换的模型', async () => {
    const { host, sent, broadcasts, state } = harness()
    await host.open({})
    host.handleClientMessage(1, { id: 1, method: 'thread/start', params: { cwd: '/work' } })
    await flush()
    const thread = (responseFor(sent, 1)?.result as { thread: { id: string } }).thread
    const params = { threadId: thread.id, model: 'provider/model', effort: 'high', input: [{ type: 'text', text: '你好' }] }
    state.rejectThinking = true
    host.handleClientMessage(1, { id: 2, method: 'turn/start', params })
    await flush()
    expect(responseFor(sent, 2)?.error).toMatchObject({ message: expect.stringContaining('消息未发送') })
    expect(state.commands).not.toContain('prompt')
    expect(broadcasts.some(({ msg }) => msg.method === 'turn/started')).toBe(false)
    expect(host.activeTurns).toBe(0)

    state.rejectThinking = false
    host.handleClientMessage(1, { id: 3, method: 'turn/start', params })
    await flush()
    expect(responseFor(sent, 3)).toHaveProperty('result.turn.status', 'inProgress')
    expect(state.commands.filter((name) => name === 'set_model')).toHaveLength(1)
    expect(state.commands.filter((name) => name === 'set_thinking_level')).toHaveLength(2)
    expect(state.commands.filter((name) => name === 'prompt')).toHaveLength(1)
    host.shutdown()
  })

  it('thread/list 与 thread/read 走只读会话解析 / switch_session + get_messages', async () => {
    const { host, sent, state } = harness([
      {
        meta: { id: 'fake-session', cwd: '/work', preview: '列出当前目录' },
        sessionFile: '/tmp/fake-session.jsonl',
      },
    ])
    await host.open({})
    host.handleClientMessage(1, { id: 3, method: 'thread/list', params: { cwd: '/work' } })
    await flush()
    const listed = (responseFor(sent, 3)?.result as { data?: { id: string }[] })?.data
    expect(listed).toHaveLength(1)
    expect(listed?.[0]?.id).toBe('fake-session')

    host.handleClientMessage(1, { id: 4, method: 'thread/read', params: { threadId: 'fake-session' } })
    await flush()
    expect((responseFor(sent, 4)?.result as { thread?: { id?: string } })?.thread?.id).toBe(
      'fake-session',
    )
    expect(state.commands).toContain('switch_session')
    expect(state.commands).toContain('get_messages')
  })

  it('未列过会话时也能按 ID 恢复，取消切换后允许重试', async () => {
    const { host, sent, state, rpcOptions } = harness([
      { meta: { id: 'fake-session', cwd: '/other/project', preview: '历史' }, sessionFile: '/tmp/old.jsonl' },
    ])
    await host.open({})

    state.cancelSwitch = true
    host.handleClientMessage(1, { id: 1, method: 'thread/resume', params: { threadId: 'fake-session' } })
    await flush()
    expect(responseFor(sent, 1)?.error).toMatchObject({ message: '切换到 pi 历史对话失败' })
    expect(state.commands).toEqual(['switch_session'])
    expect(state.closed).toBe(true)

    state.cancelSwitch = false
    host.handleClientMessage(1, { id: 2, method: 'thread/read', params: { threadId: 'fake-session' } })
    host.handleClientMessage(2, { id: 3, method: 'thread/resume', params: { threadId: 'fake-session' } })
    await flush()
    expect(responseFor(sent, 2)?.result).toMatchObject({ thread: { id: 'fake-session', cwd: '/other/project' } })
    expect(responseFor(sent, 3)?.result).toEqual(responseFor(sent, 2)?.result)
    expect(state.commands).toEqual(['switch_session', 'switch_session', 'get_state', 'get_available_models', 'get_messages', 'get_messages'])
    expect(rpcOptions.map((options) => options.cwd)).toEqual(['/other/project', '/other/project'])

    host.handleClientMessage(1, { id: 4, method: 'thread/read', params: { threadId: 'missing' } })
    await flush()
    expect(responseFor(sent, 4)?.error).toMatchObject({ message: '未找到 pi 对话' })
    expect(rpcOptions).toHaveLength(2)
    host.shutdown()
  })

  it('shutdown 结束全部 pi 子进程', async () => {
    const { host, state } = harness()
    await host.open({})
    host.handleClientMessage(1, { id: 1, method: 'thread/start', params: { cwd: '/work' } })
    await flush()
    host.shutdown()
    expect(state.closed).toBe(true)
    expect(host.status().running).toBe(false)
  })
})

it('临时侧聊禁用工具，结束后关闭对应 RPC 进程', async () => {
  const { host, sent, broadcasts, state, rpcOptions } = harness()
  await host.open({})
  host.handleClientMessage(1, { id: 1, method: 'thread/start', params: { cwd: '/work', ephemeral: true } })
  await flush()
  expect(rpcOptions[0]?.extraArgs).toEqual(['--no-session', '--no-tools', '--no-extensions'])
  host.handleClientMessage(1, { id: 2, method: 'thread/unsubscribe', params: { threadId: 'fake-session' } })
  await flush()
  expect(responseFor(sent, 2)?.result).toEqual({ status: 'unsubscribed' })
  expect(state.closed).toBe(true)
  expect(broadcasts.some(({ msg }) => msg.method === 'thread/closed')).toBe(true)
})

it('pi 取消创建临时会话时释放待建进程，允许重试', async () => {
  const { host, state, sent } = harness()
  await host.open({})
  state.cancelNew = true
  host.handleClientMessage(1, { id: 1, method: 'thread/start', params: { cwd: '/work', ephemeral: true } })
  await flush()
  expect(responseFor(sent, 1)).toHaveProperty('error')
  expect(state.closed).toBe(true)
  state.cancelNew = false
  host.handleClientMessage(1, { id: 2, method: 'thread/start', params: { cwd: '/work', ephemeral: true } })
  await flush()
  expect(responseFor(sent, 2)?.result).toHaveProperty('thread.id', 'fake-session')
  host.shutdown()
})

describe('PiHost 扩展对话框、改名、技能与上下文占用', () => {
  const threadId = 'fake-session'
  const sessions = [{ meta: { id: threadId, cwd: '/work' }, sessionFile: '/tmp/fake-session.jsonl' }]
  const start = async () => {
    const h = harness(sessions)
    const request = (id: number, method: string, params: RpcRecord = {}) =>
      h.host.handleClientMessage(1, { id, method, params: { threadId, ...params } })
    await h.host.open({})
    request(1, 'turn/start', { input: [{ type: 'text', text: '问' }] })
    await flush()
    const turnId = (responseFor(h.sent, 1)?.result as { turn: { id: string } }).turn.id
    const method = (name: string) => h.broadcasts.filter(({ msg }) => msg.method === name).map(({ msg }) => msg)
    return { ...h, request, turnId, method }
  }

  it('对话框作为提问交给用户，回答写回 pi 并撤掉卡片', async () => {
    const h = await start()
    h.rpc().dialog({ type: 'extension_ui_request', id: 'ui-1', method: 'confirm', title: '继续？' })
    const asked = h.method('item/tool/requestUserInput')[0]!
    expect(asked.params).toMatchObject({ threadId, turnId: h.turnId })
    expect(h.state.dialogResponses).toBeUndefined()
    h.host.handleClientMessage(1, { id: asked.id, result: { answers: { q0: { answers: ['是'] } } } })
    await flush()
    expect(h.state.dialogResponses).toEqual([{ type: 'extension_ui_response', id: 'ui-1', confirmed: true }])
    expect(h.method('serverRequest/resolved')[0]?.params).toMatchObject({ requestId: asked.id })
    h.host.shutdown()
  })

  it('停止本轮时取消未回答的对话框', async () => {
    const h = await start()
    h.rpc().dialog({ type: 'extension_ui_request', id: 'ui-2', method: 'input', title: '输入' })
    h.request(2, 'turn/interrupt')
    await flush()
    expect(h.state.dialogResponses).toEqual([{ type: 'extension_ui_response', id: 'ui-2', cancelled: true }])
    expect(h.method('serverRequest/resolved')).toHaveLength(1)
    h.host.shutdown()
  })

  it('经官方 RPC 改名、列技能并上报上下文占用', async () => {
    const h = await start()
    h.state.handleCommand = (type) => {
      if (type === 'get_commands') {
        return { success: true, data: { commands: [
          { name: 'skill:review', description: '审查', source: 'skill', sourceInfo: { path: '/s', scope: 'project' } },
          { name: 'skill:run', source: 'skill', sourceInfo: { path: '/run', scope: 'temporary' } },
          { name: 'skill:personal', source: 'skill', path: '/personal', location: 'user' },
          { name: 'skill:unknown', source: 'skill' },
          { name: 'fix', source: 'prompt' },
        ] } }
      }
      if (type === 'get_session_stats') {
        return { success: true, data: { contextUsage: { tokens: 600, contextWindow: 2000 } } }
      }
      return undefined
    }
    h.request(2, 'thread/name/set', { name: ' 新名字 ' })
    h.request(3, 'skills/list', { cwds: ['/work'] })
    h.rpc().emit({ type: 'agent_settled' })
    await flush()
    expect(responseFor(h.sent, 2)?.result).toEqual({})
    expect(h.method('thread/name/updated')[0]?.params).toEqual({ threadId, threadName: '新名字' })
    expect(responseFor(h.sent, 3)?.result).toEqual({ data: [{ cwd: '/work', errors: [], skills: [
      { name: 'skill:review', description: '审查', path: '/s', scope: 'repo', enabled: true },
      { name: 'skill:run', description: '', path: '/run', scope: 'temporary', enabled: true },
      { name: 'skill:personal', description: '', path: '/personal', scope: 'user', enabled: true },
      { name: 'skill:unknown', description: '', path: '', enabled: true },
    ] }] })
    // 刚加入的项目还没有 pi 进程，先列出用户级技能，不带其他项目的技能。
    h.request(4, 'skills/list', { cwds: ['/fresh'] })
    await flush()
    expect(responseFor(h.sent, 4)?.result).toEqual({ data: [{ cwd: '/fresh', errors: [], skills: [
      { name: 'skill:personal', description: '', path: '/personal', scope: 'user', enabled: true },
    ] }] })
    expect(h.method('thread/tokenUsage/updated').at(-1)?.params).toMatchObject({
      turnId: h.turnId, tokenUsage: { modelContextWindow: 2000, last: { totalTokens: 600 } },
    })
    h.host.shutdown()
  })
})

const running = async (idleTimeoutMs?: number) => {
  const threadId = 'fake-session'
  const h = harness(
    [{ meta: { id: threadId, cwd: '/work' }, sessionFile: '/tmp/fake-session.jsonl' }], undefined, idleTimeoutMs,
  )
  const request = (id: number, method: string, params: RpcRecord = {}) =>
    h.host.handleClientMessage(1, { id, method, params: { threadId, ...params } })
  const notes = (name: string) =>
    h.broadcasts.filter(({ msg }) => msg.method === name).map(({ msg }) => msg.params as RpcRecord)
  const turnIdOf = (id: number) => (responseFor(h.sent, id)?.result as { turn: { id: string } }).turn.id
  /** 开一轮并让 pi 开始处理首条消息。 */
  const start = async () => {
    request(1, 'turn/start', { input: [{ type: 'text', text: '问' }] })
    await flush()
    h.rpc().emit({ type: 'agent_start' })
    h.rpc().emit({ type: 'message_start', message: { role: 'user', content: '问', timestamp: 1 } })
    return turnIdOf(1)
  }
  /** 只加载会话进程，不开轮次。 */
  const load = async () => {
    request(90, 'thread/read')
    await flush()
  }
  await h.host.open({})
  return { ...h, request, notes, turnIdOf, start, load }
}

describe('PiHost 停止', () => {
  const steer = (turnId: string, clientId = 'c1') =>
    ({ expectedTurnId: turnId, input: [{ type: 'text', text: '补充' }], clientUserMessageId: clientId })
  const legacy = (type: string) =>
    type === 'clear_queue' ? { success: false, error: 'Unknown command: clear_queue' } : undefined

  it('先 clear_queue 再 abort，撤掉未送达的引导', async () => {
    const h = await running()
    const turnId = await h.start()
    h.request(2, 'turn/steer', steer(turnId))
    await flush()
    h.request(3, 'turn/interrupt')
    await flush()
    expect(h.state.commands.slice(-2)).toEqual(['clear_queue', 'abort'])
    h.rpc().emit({ type: 'agent_settled', aborted: true })
    await flush()
    expect(responseFor(h.sent, 3)?.result).toEqual({})
    expect(h.notes('turn/completed')).toMatchObject([{ turn: { id: turnId, status: 'interrupted' } }])
    // 撤掉的引导不能认领之后的用户消息。
    h.rpc().emit({ type: 'agent_start' })
    h.rpc().emit({ type: 'message_start', message: { role: 'user', content: '扩展消息', timestamp: 9 } })
    const echo = h.notes('item/completed').at(-1)?.item as RpcRecord
    expect(echo).toMatchObject({ type: 'userMessage', content: [{ type: 'text', text: '扩展消息' }] })
    expect(echo).not.toHaveProperty('steering')
    expect(echo.clientId ?? null).toBeNull()
    h.host.shutdown()
  })

  it.each([
    ['旧版 pi 不认识命令', (): RpcRecord => ({ success: false, error: 'Unknown command: clear_queue' })],
    ['命令超时', (): RpcRecord => { throw new Error('pi clear_queue 超时') }],
  ])('clear_queue 失败时仍发送 abort：%s', async (_name, fail) => {
    const h = await running()
    const turnId = await h.start()
    h.state.handleCommand = (type) => type === 'clear_queue' ? fail() : undefined
    h.request(2, 'turn/interrupt')
    await flush()
    expect(h.state.commands.slice(-2)).toEqual(['clear_queue', 'abort'])
    expect(h.state.closed).toBe(false)
    h.rpc().emit({ type: 'agent_settled', aborted: true })
    await flush()
    expect(responseFor(h.sent, 2)?.result).toEqual({})
    expect(h.notes('turn/completed')).toMatchObject([{ turn: { id: turnId, status: 'interrupted' } }])
    h.host.shutdown()
  })

  it('旧版 pi 还有未送达的引导时结束进程，避免 abort 后继续执行', async () => {
    const h = await running()
    const turnId = await h.start()
    h.state.handleCommand = legacy
    h.request(2, 'turn/steer', steer(turnId))
    await flush()
    const old = h.rpc()
    h.request(3, 'turn/interrupt')
    await flush()
    expect(h.state.commands.slice(-2)).toEqual(['clear_queue', 'abort'])
    expect(h.state.closed).toBe(true)
    expect(h.notes('turn/completed')).toMatchObject([{ turn: { id: turnId, status: 'interrupted' } }])
    // 退出中的旧进程再发事件也不能开新轮次。
    old.emit({ type: 'agent_start' })
    expect(h.notes('turn/started')).toHaveLength(1)
    expect(h.host.activeTurns).toBe(0)
    h.host.shutdown()
  })

  it('停止时等在途引导回执后再清队列，排在后面的引导退回客户端', async () => {
    const h = await running()
    const turnId = await h.start()
    const command = h.rpc().command.bind(h.rpc())
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    h.rpc().command = async (type, payload) => {
      const response = await command(type, payload)
      if (type === 'steer') await gate
      return response
    }
    h.request(2, 'turn/steer', steer(turnId))
    await flush()
    h.request(3, 'turn/steer', steer(turnId, 'c2'))
    h.request(4, 'turn/interrupt')
    await flush()
    expect(h.state.commands).not.toContain('clear_queue')
    release()
    await flush()
    expect(h.state.commands.slice(-3)).toEqual(['steer', 'clear_queue', 'abort'])
    expect(responseFor(h.sent, 3)?.error).toMatchObject({ code: -32602 })
    h.host.shutdown()
  })

  it('多端同时停止共用一次请求，停止期间迟到的扩展弹窗会取消', async () => {
    const h = await running()
    try {
      const turnId = await h.start()
      const rpc = h.rpc()
      const command = rpc.command.bind(rpc)
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      rpc.command = async (type, payload) => {
        const response = await command(type, payload)
        if (type === 'clear_queue') await gate
        return response
      }
      h.request(2, 'turn/interrupt', { turnId })
      h.host.handleClientMessage(2, { id: 3, method: 'turn/interrupt', params: { threadId: 'fake-session', turnId } })
      await flush()
      rpc.dialog({ type: 'extension_ui_request', id: 'late-dialog', method: 'input', title: '输入' })
      expect(h.state.dialogResponses).toEqual([{ type: 'extension_ui_response', id: 'late-dialog', cancelled: true }])
      expect(h.notes('item/tool/requestUserInput')).toHaveLength(0)
      release()
      await flush()
      rpc.emit({ type: 'agent_settled', aborted: true })
      await flush()
      expect(h.state.commands.filter((type) => type === 'clear_queue' || type === 'abort')).toEqual(['clear_queue', 'abort'])
      expect(responseFor(h.sent, 2)?.result).toEqual({})
      expect(responseFor(h.sent, 3)?.result).toEqual({})
    } finally {
      h.host.shutdown()
    }
  })

  it('清队列期间旧轮结束时，延迟或重试的停止请求不会打断新轮', async () => {
    const h = await running()
    try {
      const turnId = await h.start()
      const rpc = h.rpc()
      const command = rpc.command.bind(rpc)
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      rpc.command = async (type, payload) => {
        const response = await command(type, payload)
        if (type === 'clear_queue') await gate
        return response
      }
      h.request(2, 'turn/interrupt', { turnId })
      await flush()
      expect(h.state.commands).toContain('clear_queue')
      rpc.emit({ type: 'agent_settled' })
      rpc.emit({ type: 'agent_start' })
      release()
      h.request(3, 'turn/interrupt', { turnId })
      await flush()
      expect(responseFor(h.sent, 2)?.result).toEqual({})
      expect(responseFor(h.sent, 3)?.error).toMatchObject({ code: -32602 })
      expect(h.state.commands).not.toContain('abort')
      expect(h.host.activeTurns).toBe(1)
    } finally {
      h.host.shutdown()
    }
  })

  it.each(['回绝', '超时'])('abort %s时等 pi 进程实际退出，再通知中断并允许继续', async (failure) => {
    const h = await running()
    try {
      const turnId = await h.start()
      const rpc = h.rpc()
      const command = rpc.command.bind(rpc)
      const forceClose = rpc.forceClose.bind(rpc)
      let exit!: () => void
      const exitGate = new Promise<void>((resolve) => { exit = resolve })
      rpc.forceClose = async () => { await exitGate; await forceClose() }
      rpc.command = (type, payload, timeoutMs) => {
        if (type !== 'abort') return command(type, payload)
        h.state.commands.push(type)
        if (failure === '回绝') return Promise.resolve({ success: false, error: 'abort failed' })
        return new Promise((_resolve, reject) => setTimeout(() => reject(new Error('pi abort 超时')), timeoutMs))
      }
      vi.useFakeTimers()
      h.request(2, 'turn/interrupt', { turnId })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(h.state.commands).toContain('abort')
      expect(responseFor(h.sent, 2)).toBeUndefined()
      expect(h.notes('turn/completed')).toHaveLength(0)
      exit()
      await vi.advanceTimersByTimeAsync(0)
      expect(responseFor(h.sent, 2)?.result).toEqual({})
      expect(h.notes('turn/completed')).toMatchObject([{ turn: { id: turnId, status: 'interrupted' } }])
      vi.useRealTimers()
      h.request(3, 'turn/start', { input: [{ type: 'text', text: '继续' }] })
      await flush()
      expect(h.rpc()).not.toBe(rpc)
      expect(h.turnIdOf(3)).not.toBe(turnId)
    } finally {
      vi.useRealTimers()
      h.host.shutdown()
    }
  })

  it('首条 prompt 卡在确认前也能停止，未落盘的会话可用原 ID 继续', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'qn-pi-stop-'))
    const h = harness([], stateDir)
    const request = (id: number, method: string, params: RpcRecord = {}) =>
      h.host.handleClientMessage(1, { id, method, params: { threadId: 'fake-session', ...params } })
    try {
      let rejectPrompt!: (err: Error) => void
      const pendingPrompt = new Promise<RpcRecord>((_resolve, reject) => { rejectPrompt = reject })
      h.state.handleCommand = (type) => {
        if (type === 'get_state') return { success: true, data: { sessionId: 'fake-session', sessionFile: join(stateDir, 'unsaved.jsonl') } }
        if (type === 'prompt') return pendingPrompt
      }
      await h.host.open({})
      request(1, 'thread/start', { cwd: stateDir })
      await flush()
      expect(responseFor(h.sent, 1)?.result).toHaveProperty('thread.id', 'fake-session')
      request(2, 'turn/start', { input: [{ type: 'text', text: '问' }] })
      await flush()
      const turnId = (h.broadcasts.find(({ msg }) => msg.method === 'turn/started')?.msg.params as { turn: { id: string } }).turn.id
      const rpc = h.rpc()
      const forceClose = rpc.forceClose.bind(rpc)
      rpc.forceClose = async () => {
        await forceClose()
        rejectPrompt(new Error('pi RPC 已退出'))
      }
      vi.useFakeTimers()
      request(3, 'turn/interrupt', { turnId })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(responseFor(h.sent, 2)?.result).toHaveProperty('turn.id', turnId)
      expect(responseFor(h.sent, 3)?.result).toEqual({})
      expect(h.broadcasts.find(({ msg }) => msg.method === 'turn/completed')?.msg.params)
        .toMatchObject({ turn: { id: turnId, status: 'interrupted' } })
      vi.useRealTimers()

      h.state.handleCommand = (type) => type === 'get_state'
        ? { success: true, data: { sessionId: 'fake-session', sessionFile: join(stateDir, 'restored.jsonl') } } : undefined
      request(4, 'turn/start', { input: [{ type: 'text', text: '继续' }] })
      await vi.waitFor(() => expect(responseFor(h.sent, 4)?.result).toHaveProperty('turn.id'))
      expect(h.rpcOptions.at(-1)?.extraArgs?.slice(-2)).toEqual(['--session-id', 'fake-session'])
      expect(h.state.commands).not.toContain('switch_session')
    } finally {
      vi.useRealTimers()
      h.host.shutdown()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})

describe('PiHost 非 prompt 发起的运行', () => {
  it('agent_start 建立轮次，回显用户消息并在 agent_settled 结束', async () => {
    const h = await running()
    await h.load()
    h.rpc().emit({ type: 'agent_start' })
    expect(h.host.activeTurns).toBe(1)
    const turnId = (h.notes('turn/started')[0]?.turn as { id: string }).id
    h.rpc().emit({ type: 'turn_start' })
    h.rpc().emit({ type: 'message_start', message: { role: 'user', content: '排队的消息', timestamp: 5 } })
    h.rpc().emit({ type: 'message_start', message: { role: 'assistant', content: [] } })
    h.rpc().emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '续跑回答' }] } })
    // 一次底层运行结束后可能还有续跑，只有 agent_settled 收尾。
    h.rpc().emit({ type: 'agent_end', messages: [], willRetry: false })
    h.rpc().emit({ type: 'agent_start' })
    expect(h.host.activeTurns).toBe(1)
    h.rpc().emit({ type: 'agent_settled', aborted: false })
    expect(h.notes('turn/started')).toHaveLength(1)
    expect(h.notes('turn/completed')).toMatchObject([{ turn: { id: turnId, status: 'completed', items: [
      { type: 'userMessage', id: `${turnId}-user` }, { type: 'agentMessage', text: '续跑回答' },
    ] } }])
    expect(h.host.activeTurns).toBe(0)
    // 重读历史沿用实时事件里的用户条目 ID。
    h.state.messages = [{ role: 'user', content: '排队的消息', timestamp: 5 }]
    h.request(91, 'thread/read')
    await flush()
    expect(responseFor(h.sent, 91)?.result).toMatchObject({ thread: { turns: [{ items: [{ id: `${turnId}-user` }] }] } })
    h.host.shutdown()
  })

  it('空闲期间的非运行事件不开轮次，自动压缩仍显示', async () => {
    const h = await running()
    await h.load()
    const custom = { role: 'custom', customType: 'note', content: '提示', display: true }
    for (const event of [
      { type: 'message_start', message: custom },
      { type: 'message_end', message: custom },
      { type: 'message_end', message: { ...custom, display: false } },
      { type: 'queue_update', steering: [], followUp: [] },
      { type: 'compaction_start', reason: 'threshold' },
      { type: 'compaction_end', reason: 'threshold', aborted: false, result: { tokensBefore: 150_000, estimatedTokensAfter: 32_000 } },
      { type: 'compaction_end', reason: 'threshold', aborted: false, errorMessage: '失败' },
      { type: 'entry_appended', entry: {} },
      { type: 'extension_error', error: '坏了' },
      { type: 'agent_end', messages: [], willRetry: false },
      { type: 'agent_settled', aborted: false },
    ]) h.rpc().emit(event)
    expect(h.broadcasts.map(({ msg }) => msg)).toMatchObject([
      { method: 'item/completed', params: { item: { type: 'piCustomMessage', text: '提示' } } },
      { method: 'item/completed', params: { item: { type: 'contextCompaction', status: 'completed', tokensBefore: 150_000, tokensAfter: 32_000 } } },
    ])
    expect(h.host.activeTurns).toBe(0)
    h.host.shutdown()
  })

  it('空闲定时器不关闭自发运行中的进程，结束后重新计时', async () => {
    const h = await running(30)
    await h.load()
    h.rpc().emit({ type: 'agent_start' })
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(h.state.closed).toBe(false)
    h.rpc().emit({ type: 'agent_settled' })
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(h.state.closed).toBe(true)
    h.host.shutdown()
  })

  it('准备发送时 pi 已自行开跑，拒绝本次发送且不打断该轮', async () => {
    const h = await running()
    await h.load()
    h.state.handleCommand = (type) => {
      if (type === 'set_model') h.rpc().emit({ type: 'agent_start' })
      return undefined
    }
    h.request(2, 'turn/start', { model: 'p/m', input: [{ type: 'text', text: '问' }] })
    await flush()
    expect(responseFor(h.sent, 2)?.error).toBeDefined()
    expect(h.state.commands).not.toContain('prompt')
    expect(h.notes('turn/completed')).toEqual([])
    expect(h.host.activeTurns).toBe(1)
    h.host.shutdown()
  })

  it('prompt 回执 handled 但扩展已开跑时，本轮保持到 agent_settled', async () => {
    const h = await running()
    await h.load()
    h.state.handleCommand = (type) => {
      if (type !== 'prompt') return undefined
      h.rpc().emit({ type: 'agent_start' })
      return { success: true, data: { disposition: 'handled' } }
    }
    h.request(2, 'turn/start', { input: [{ type: 'text', text: '/kick' }] })
    await flush()
    expect(h.notes('turn/completed')).toEqual([])
    h.rpc().emit({ type: 'message_start', message: { role: 'user', content: '扩展发起', timestamp: 3 } })
    h.rpc().emit({ type: 'agent_settled' })
    expect(h.notes('turn/completed')).toMatchObject([{ turn: { id: h.turnIdOf(2), status: 'completed', items: [
      { content: [{ text: '/kick' }] }, { content: [{ text: '扩展发起' }] },
    ] } }])
    h.host.shutdown()
  })

  it('prompt 因 pi 正在运行被拒时，另建轮次接住该运行', async () => {
    const h = await running()
    await h.load()
    h.state.handleCommand = (type) => {
      if (type !== 'prompt') return undefined
      h.rpc().emit({ type: 'agent_start' })
      return { success: false, error: 'Agent is already processing' }
    }
    h.request(2, 'turn/start', { input: [{ type: 'text', text: '问' }] })
    await flush()
    expect(responseFor(h.sent, 2)?.error).toMatchObject({ code: -32602, message: 'Agent is already processing' })
    const preview = h.notes('turn/started')[0]!.turn as { id: string }
    expect(h.notes('turn/completed')).toMatchObject([{ turn: { id: preview.id, status: 'failed' } }])
    expect(h.notes('turn/started')).toHaveLength(2)
    expect(h.host.activeTurns).toBe(1)
    h.host.shutdown()
  })

  it('手动压缩结束时 pi 已在运行，接着建立轮次', async () => {
    const h = await running()
    h.state.compact = async () => {
      h.rpc().emit({ type: 'agent_start' })
      return { success: true }
    }
    h.request(2, 'thread/compact/start')
    await flush()
    expect(h.notes('turn/completed')).toHaveLength(1)
    expect(h.notes('turn/started')).toHaveLength(2)
    expect(h.host.activeTurns).toBe(1)
    h.host.shutdown()
  })
})

describe('PiHost qingcode/commands/list', () => {
  it('没有运行中的会话进程时返回空列表，不启动 pi', async () => {
    const h = await running()
    h.request(1, 'qingcode/commands/list')
    await flush()
    expect(responseFor(h.sent, 1)?.result).toEqual({ commands: [] })
    expect(h.rpcOptions).toHaveLength(0)
    h.host.shutdown()
  })

  it('同一进程的命令和技能合并在途 get_commands，后续读取发起新查询', async () => {
    const h = await running()
    await h.load()
    h.state.handleCommand = (type) => type === 'get_commands' ? { success: true, data: { commands: [
      { name: 'skill:review', description: '审查', source: 'skill' },
      { name: 'fix', source: 'prompt' },
      { name: 'deploy', description: '发布', source: 'extension' },
      { description: '缺名称' },
    ] } } : undefined
    h.request(1, 'qingcode/commands/list')
    h.request(2, 'skills/list', { cwds: ['/work'] })
    await flush()
    expect(responseFor(h.sent, 1)?.result).toEqual({ commands: [
      { name: 'skill:review', description: '审查' },
      { name: 'fix', description: '' },
      { name: 'deploy', description: '发布' },
    ] })
    expect(responseFor(h.sent, 2)?.result).toMatchObject({ data: [{ cwd: '/work', skills: [{ name: 'skill:review' }] }] })
    expect(h.state.commands.filter((command) => command === 'get_commands')).toHaveLength(1)

    h.request(3, 'qingcode/commands/list')
    h.host.handleClientMessage(1, { id: 4, method: 'qingcode/commands/list', params: {} })
    await flush()
    expect(responseFor(h.sent, 3)?.result).toEqual(responseFor(h.sent, 1)?.result)
    expect(responseFor(h.sent, 4)?.error).toMatchObject({ code: -32602 })
    expect(h.state.commands.filter((command) => command === 'get_commands')).toHaveLength(2)
    h.host.shutdown()
  })
})

it.skipIf(process.env.QN_PI_E2E !== '1')('真实 pi 首轮自动命名写入原会话，不增加聊天消息', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'qn-pi-title-'))
  const sent: { msg: ServerMessage }[] = []
  const events: RpcRecord[] = []
  const host = createPiHost({
    send: (_, msg) => sent.push({ msg }),
    broadcastRecv: (_, msg) => events.push(msg as RpcRecord),
    broadcastEvt: () => {},
    log: () => {},
  }, {
    createRpc: options => new PiRpcProcess({
      ...options,
      extraArgs: [...options.extraArgs ?? [], '--session-dir', cwd, '--no-extensions', '--no-tools', '--no-mcp', '--no-context-files'],
    }),
  })
  try {
    await host.open({})
    host.handleClientMessage(1, { id: 1, method: 'thread/start', params: { cwd } })
    await expect.poll(() => responseFor(sent, 1)?.result, { timeout: 15_000 }).toBeTruthy()
    const { thread } = responseFor(sent, 1)?.result as { thread: { id: string } }
    host.handleClientMessage(1, { id: 2, method: 'turn/start', params: {
      threadId: thread.id, input: [{ type: 'text', text: '用一句话说明如何给数据库建立索引' }],
    } })
    await expect.poll(() => events.map(e => e.method), { timeout: 60_000 }).toContain('thread/name/updated')
    const { threadName } = events.find(e => e.method === 'thread/name/updated')!.params as RpcRecord
    expect(threadName).toBeTruthy()
    const files = readdirSync(cwd, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.jsonl'))
    expect(files).toHaveLength(1)
    const rows = readFileSync(join(cwd, files[0]!), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(rows).toContainEqual(expect.objectContaining({ type: 'session_info', name: threadName }))
    expect(rows.filter(row => row.message?.role === 'user')).toHaveLength(1)
  } finally {
    host.shutdown()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10 })
  }
}, 90_000)

it.each(['成功', '手动改名', '原生已有名称', '标题无效', '中断', '临时会话'] as const)(
  'pi 首轮异步命名只尝试一次，%s', async scenario => {
    const h = harness()
    const threadId = 'fake-session'
    const names: unknown[] = []
    const request = (id: number, method: string, params: RpcRecord) =>
      h.host.handleClientMessage(1, { id, method, params: { threadId, ...params } })
    const input = [
      { type: 'text', text: '如何修复登录超时' },
      { type: 'text', text: PROJECT_TOOL_GUIDE_START + '\n工具说明' },
    ]
    const assistant = { role: 'assistant', provider: 'test', model: 'example', stopReason: 'stop', content: [{ type: 'text', text: '检查配置' }] }
    try {
      await h.host.open({})
      request(1, 'thread/start', { cwd: '/work', ephemeral: scenario === '临时会话' })
      await flush()
      const main = h.rpc()
      const finish = (aborted = false) => {
        main.emit({ type: 'message_end', message: assistant })
        main.emit({ type: 'agent_settled', aborted })
      }
      const commands: [string, RpcRecord][] = []
      h.state.handleCommand = (type, payload) => {
        commands.push([type, payload])
        if (type === 'set_session_name') names.push(payload.name)
        if (type === 'get_state' && scenario === '原生已有名称') {
          return { success: true, data: { sessionId: threadId, sessionName: '原名' } }
        }
      }
      request(2, 'turn/start', { input })
      await flush()
      finish(scenario === '中断')
      await flush()
      expect(h.broadcasts.some(e => e.msg.method === 'turn/completed')).toBe(true)
      if (scenario === '中断' || scenario === '临时会话') {
        expect(h.rpc()).toBe(main)
        return
      }
      const worker = h.rpc()
      expect(worker).not.toBe(main)
      expect(h.rpcOptions.at(-1)?.extraArgs).toEqual(expect.arrayContaining(['--no-tools', '--no-session', '--no-extensions']))
      expect(commands).toContainEqual(['set_model', { provider: 'test', modelId: 'example' }])
      const prompt = commands.filter(([type]) => type === 'prompt').at(-1)?.[1].message
      expect(prompt).toContain(input[0]!.text)
      expect(prompt).not.toContain('工具说明')
      if (scenario === '手动改名') {
        request(3, 'thread/name/set', { name: '手动' })
        await flush()
      }
      const text = scenario === '标题无效' ? '第一行\n第二行' : '“登录超时排查”'
      worker.emit({ type: 'message_end', message: { ...assistant, content: [{ type: 'text', text }] } })
      worker.emit({ type: 'agent_settled' })
      await flush()
      expect(worker.running).toBe(false)
      const expected = scenario === '成功' ? ['登录超时排查'] : scenario === '手动改名' ? ['手动'] : []
      expect(names).toEqual(expected)
      expect(h.broadcasts.filter(e => e.msg.method === 'thread/name/updated').map(e => e.msg.params))
        .toEqual(expected.map(threadName => ({ threadId, threadName })))
      request(4, 'turn/start', { input })
      await flush()
      finish()
      await flush()
      expect(h.rpc()).toBe(worker)
      expect(names).toEqual(expected)
    } finally { h.host.shutdown() }
  },
)
