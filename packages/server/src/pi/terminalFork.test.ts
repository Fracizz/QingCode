/**
 * 终端转对话：终端里官方 pi CLI 用 --session-id 建的会话只存在于官方会话目录，
 * 从未由 host 打开过。核对 thread/list 能列出、thread/fork 能经官方 RPC
 * switch_session + clone 分支，且不向 CLI 注入任何 prompt。
 */
import type { ServerMessage } from '@qn/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { AgentHostHub } from '../agentHost'
import { createPiHost } from './host'
import type { PiRpcProcess, PiRpcOptions, RpcRecord } from './rpc'
import type { PiSessionInfo } from './sessions'

const TERMINAL_ID = 'pi-terminal-session'
const BRANCH_ID = 'pi-branch-session'
const SOURCE_FILE = '/home/u/.pi/agent/sessions/--work-demo--/pi-terminal-session.jsonl'
const BRANCH_FILE = '/home/u/.pi/agent/sessions/--work-demo--/pi-branch-session.jsonl'
const CWD = '/work/demo'

interface FakeState {
  commands: string[]
  switchPaths: string[]
  cloned: boolean
}

function fakeRpc(state: FakeState): PiRpcProcess {
  const listeners = new Set<(record: RpcRecord) => void>()
  const rpc = {
    running: true,
    pid: 1,
    start: () => undefined,
    close: () => undefined,
    command: async (type: string, payload: RpcRecord = {}): Promise<RpcRecord> => {
      state.commands.push(type)
      switch (type) {
        case 'switch_session':
          state.switchPaths.push(String(payload.sessionPath ?? ''))
          return { type: 'response', success: true, data: {} }
        case 'clone':
          state.cloned = true
          return { type: 'response', success: true, data: {} }
        case 'get_state':
          return state.cloned
            ? { type: 'response', success: true, data: { sessionId: BRANCH_ID, sessionFile: BRANCH_FILE } }
            : { type: 'response', success: true, data: { sessionId: TERMINAL_ID, sessionFile: SOURCE_FILE } }
        case 'get_messages':
          return { type: 'response', success: true, data: { messages: [] } }
        default:
          return { type: 'response', success: true, data: {} }
      }
    },
    onEvent: (cb: (record: RpcRecord) => void) => { listeners.add(cb); return () => { listeners.delete(cb) } },
    onExit: () => () => undefined,
    onDialog: () => () => undefined,
    respondDialog: () => undefined,
    releaseDialog: () => undefined,
  }
  return rpc as unknown as PiRpcProcess
}

function harness(sessions: PiSessionInfo[]) {
  const sent: { msg: ServerMessage }[] = []
  const hub: AgentHostHub = {
    send: (_clientId, msg) => { sent.push({ msg }) },
    broadcastRecv: () => undefined,
    broadcastEvt: () => undefined,
    log: () => undefined,
  }
  const state: FakeState = { commands: [], switchPaths: [], cloned: false }
  const rpcOptions: PiRpcOptions[] = []
  const listSessions = vi.fn(async () => sessions)
  const host = createPiHost(hub, {
    resolve: () => ({ command: 'pi', args: [], shell: false, path: 'pi', version: '1.6.1' }),
    listSessions,
    createRpc: (options) => { rpcOptions.push(options); return fakeRpc(state) },
  })
  const call = async (id: number, method: string, params: Record<string, unknown>) => {
    host.handleClientMessage(1, { id, method, params })
    await flush()
    const frame = sent.find((entry) => entry.msg.t === 'codex.recv' &&
      (entry.msg.msg as { id?: unknown })?.id === id)
    return frame?.msg.t === 'codex.recv' ? (frame.msg.msg as RpcRecord) : undefined
  }
  return { host, state, rpcOptions, listSessions, call }
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10))
}

const stored = (): PiSessionInfo[] => [
  { meta: { id: TERMINAL_ID, cwd: CWD, preview: '终端里的 pi 会话' }, sessionFile: SOURCE_FILE },
]

describe('pi 终端会话转对话', () => {
  it('thread/list 能列出只存在于官方会话目录、host 从未打开过的终端会话', async () => {
    const { host, listSessions, call } = harness(stored())
    try {
      await host.open({})
      const reply = await call(1, 'thread/list', { cwd: CWD })
      expect(reply?.error).toBeUndefined()
      const data = (reply?.result as { data: { id: string; cwd: string }[] }).data
      expect(data.map((item) => item.id)).toContain(TERMINAL_ID)
      expect(data.find((item) => item.id === TERMINAL_ID)?.cwd).toBe(CWD)
      expect(listSessions).toHaveBeenCalled()
    } finally {
      host.shutdown()
    }
  })

  it('thread/fork 经 switch_session + clone 分支出新会话且不注入 prompt', async () => {
    const { host, state, rpcOptions, call } = harness(stored())
    try {
      await host.open({})
      const reply = await call(1, 'thread/fork', { threadId: TERMINAL_ID })
      expect(reply?.error).toBeUndefined()
      expect((reply?.result as { thread: { id: string; cwd: string } }).thread.id).toBe(BRANCH_ID)
      // 官方会话路径被载入，再用官方 clone 分支；不解析 jsonl 内容合成对话，也不发 prompt。
      expect(state.switchPaths).toEqual([SOURCE_FILE])
      expect(state.commands).toContain('switch_session')
      expect(state.commands).toContain('clone')
      expect(state.commands).not.toContain('prompt')
      expect(rpcOptions).toHaveLength(1)
      expect(rpcOptions[0]?.cwd).toBe(CWD)
    } finally {
      host.shutdown()
    }
  })

  it('thread/read 也能按 id 找到该终端会话', async () => {
    const { host, state, call } = harness(stored())
    try {
      await host.open({})
      const reply = await call(1, 'thread/read', { threadId: TERMINAL_ID, includeTurns: true })
      expect(reply?.error).toBeUndefined()
      expect((reply?.result as { thread: { id: string } }).thread.id).toBe(TERMINAL_ID)
      expect(state.switchPaths).toContain(SOURCE_FILE)
    } finally {
      host.shutdown()
    }
  })
})
