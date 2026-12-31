// manager 层的 Agent 状态（OSC 7501 合并）与本地地址检测。伪造 PTY 的方式沿用 manager.test.ts。
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceContext } from '../workspace/registry'
import type { PtyBackendImpl, PtyExit, PtyProcess, PtySpawnOptions } from './backend'
import type { OpenRequest } from './logic'
import { SendModeHistory } from '../sendModeHistory'
import { TerminalManager } from './manager'
import { PROGRAM_STATUS_QUERY_REPLY } from './programStatus'
import type { TermActivityEvt, TermUrlEvt } from './types'
import type { ClaudeAgentsSkills } from '../claude/agentsSkills'
import type { ClaudeHookChannel } from './claudeHookServer'
import { parseClaudeHookBody, type ClaudeHookEvent } from './claudeHookStatus'
import { parseChatInput } from './terminalChat'
import type { PiSessionEvent } from './piSessionExtension'

class FakePty implements PtyProcess {
  readonly backend = 'python' as const
  readonly supportsResize = true
  readonly pid = 4242
  written: string[] = []
  private dataListener: ((chunk: Buffer) => void) | null = null
  private exitListener: ((exit: PtyExit) => void) | null = null
  constructor(readonly options: PtySpawnOptions) {}
  onData(listener: (chunk: Buffer) => void): void {
    this.dataListener = listener
  }
  onExit(listener: (exit: PtyExit) => void): void {
    this.exitListener = listener
  }
  write(data: Buffer): void {
    this.written.push(data.toString())
  }
  pendingWriteBytes(): number {
    return 0
  }
  resize(): boolean {
    return true
  }
  killed = false
  kill(): void {
    this.killed = true
  }
  emitData(text: string): void {
    this.dataListener?.(Buffer.from(text))
  }
  emitExit(): void {
    this.exitListener?.({ code: 0, signal: null })
  }
}

function makeCtx(clientId: number) {
  const events: Array<{ name: string; payload: unknown }> = []
  const ctx: WorkspaceContext = {
    clientId,
    emit(name, payload) {
      events.push({ name, payload })
    },
    onClose() {},
    log() {},
  }
  return {
    ctx,
    activity: () => events.filter((e) => e.name === 'term.activity').map((e) => e.payload as TermActivityEvt),
    urls: () => events.filter((e) => e.name === 'term.url').map((e) => e.payload as TermUrlEvt),
  }
}

const req = (extra: Partial<OpenRequest> = {}): OpenRequest => ({
  cwd: '/work',
  args: [],
  cols: 80,
  rows: 24,
  env: {},
  backend: 'auto',
  ...extra,
})

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64')
const osc = (body: string) => `\x1b]7501;${body}\x1b\\`

let ptys: FakePty[]
let ids: number
let clock: number

function makeManager(): TerminalManager {
  const backend: PtyBackendImpl = {
    name: 'python',
    supportsResize: true,
    async spawn(options) {
      const pty = new FakePty(options)
      ptys.push(pty)
      return pty
    },
  }
  return new TerminalManager({
    resolveBackend: async () => backend,
    env: { SHELL: '/bin/bash', PATH: '/usr/bin' },
    randomId: () => String(++ids),
    checkCwd: async () => {},
    flushDelayMs: 5,
    now: () => clock,
    agentLaunch: { newSessionId: () => 'session-1', resolveExecutable: () => null },
    // 升级放行只在开启空闲休眠时发生
    hibernateMs: 30 * 60_000,
  })
}

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index++) await Promise.resolve()
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  ptys = []
  ids = 0
  clock = 1000
})

afterEach(() => {
  vi.useRealTimers()
})

it('Codex 恢复目标菜单挡住整条草稿，单独按键仍由用户决定', async () => {
  const manager = makeManager()
  const { termId } = await manager.open(req({ agent: { kind: 'codex', from: 'session-1' } }), makeCtx(1).ctx)
  const pty = ptys[0]!
  pty.emitData('Resume\x1b[1Cpau')
  pty.emitData('sed goal? 1. Resume goal  2. Leave paused')
  expect(() => manager.write(termId, Buffer.from('hello\r'))).toThrow('请先在终端选择')
  expect(pty.written).toEqual([])
  manager.write(termId, Buffer.from('\x1b[B'))
  manager.write(termId, Buffer.from('\r'))
  manager.write(termId, Buffer.from('hello\r'))
  expect(pty.written).toEqual(['\x1b[B', '\r', 'hello\r'])
  manager.shutdown()
})

it('Codex 菜单拒绝两帧快捷键和旧版分开发送的正文与回车，手动选择后可正常发送', async () => {
  const manager = makeManager()
  const { termId } = await manager.open(req({ agent: { kind: 'codex', from: 'session-1' } }), makeCtx(1).ctx)
  const pty = ptys[0]!
  const write = (text: string, shortcut?: boolean) => manager.write(termId, Buffer.from(text), shortcut)
  const menu = () => pty.emitData('Resume paused goal? 1. Resume goal  2. Leave paused')
  write('hello', true)
  menu()
  expect(() => write('\r', true)).toThrow('请先在终端选择')
  expect(() => write('1', true)).toThrow('请先在终端选择')
  expect(() => write('1')).toThrow('请先在终端选择')
  expect(() => write('hello', true)).toThrow('请先在终端选择')
  expect(() => write('hello')).toThrow('请先在终端选择')
  write('\x1b[1;1R')
  expect(() => write('\r')).toThrow('请先在终端选择')
  expect(() => write('hello')).toThrow('请先在终端选择')
  write('\x1bOB')
  write('\r')
  write('ok', true)
  write('\r', true)
  expect(pty.written).toEqual(['hello', '\x1b[1;1R', '\x1bOB', '\r', 'ok', '\r'])
  menu()
  expect(() => write('blocked', true)).toThrow('请先在终端选择')
  write('\r')
  write('ok\r')
  menu()
  write('\x1b')
  write('ok\r')
  expect(pty.written.slice(-4)).toEqual(['\r', 'ok\r', '\x1b', 'ok\r'])
  menu()
  write('2', false)
  write('ok\r')
  expect(pty.written.slice(-2)).toEqual(['2', 'ok\r'])
  manager.shutdown()
})

describe('Agent 状态', () => {
  it.each(['codex', 'pi'] as const)('%s 仅在有续接 ID 且 CLI 明确报告空闲时放行升级', async (kind) => {
    const manager = makeManager()
    const { termId } = await manager.open(req({ agent: { kind } }), makeCtx(1).ctx)
    clock += 120_000
    expect(manager.blocksUpgrade).toBe(true)
    ptys[0]!.emitData(osc('state=done'))
    clock += 60_000
    if (kind === 'codex') {
      expect(manager.blocksUpgrade).toBe(true)
      manager.setCodexSession(termId, 'session-1')
    }
    expect(manager.blocksUpgrade).toBe(false)
    ptys[0]!.emitData(osc('state=working'))
    expect(manager.hasWorkingAgent).toBe(true)
    expect(manager.blocksUpgrade).toBe(true)
    ptys[0]!.emitData(osc('state=blocked:kind=permission'))
    expect(manager.hasWorkingAgent).toBe(false)
    clock += 60_000
    expect(manager.blocksUpgrade).toBe(true)
    manager.shutdown()
  })

  it('从未收到 OSC 7501 时退回输出节奏：只有 working/idle，source 为 output', async () => {
    const m = makeManager()
    const c = makeCtx(1)
    const opened = await m.open(req({ agent: { kind: 'claude' } }), c.ctx)
    expect(opened).toMatchObject({ busy: false, status: { state: 'idle', source: 'output' } })
    // 持续输出 1.5 秒以上判定运行中
    for (let i = 0; i < 20; i++) {
      clock += 100
      ptys[0]!.emitData('spin')
    }
    expect(c.activity()).toEqual([{ termId: opened.termId, busy: true, status: { state: 'working', source: 'output' } }])
    expect(m.list().terminals[0]).toMatchObject({ busy: true, status: { state: 'working' } })
    // 静默后收尾
    clock += 10_000
    await vi.advanceTimersByTimeAsync(5000)
    expect(c.activity().at(-1)).toEqual({ termId: opened.termId, busy: false, status: { state: 'idle', source: 'output' } })
  })

  it('没有自报时按标题推断：运行后转空闲为完成，输入后清除', async () => {
    const m = makeManager()
    const c = makeCtx(1)
    const opened = await m.open(req({ agent: { kind: 'claude' } }), c.ctx)
    const pty = ptys[0]!
    m.write(opened.termId, Buffer.from('hi\r'))
    clock += 1000
    pty.emitData('\x1b]0;◐ hi\x07')
    pty.emitData('\x1b]0;✳ hi\x07')
    expect(c.activity().map((e) => e.status?.state)).toEqual(['working', 'done'])
    expect(m.list().terminals[0]).toMatchObject({ busy: false, status: { state: 'done', source: 'output' } })
    m.write(opened.termId, Buffer.from('x'))
    expect(c.activity().at(-1)).toMatchObject({ busy: false, status: { state: 'idle' } })
  })

  it('收到根记录后以 program 为准，state/kind/msg 变化才发事件', async () => {
    const m = makeManager()
    const c = makeCtx(1)
    const opened = await m.open(req({ agent: { kind: 'claude' } }), c.ctx)
    const pty = ptys[0]!
    pty.emitData(osc('state=working'))
    pty.emitData(osc('state=working'))
    pty.emitData(osc(`state=blocked:kind=permission:msg=${b64('approve Write: a.ts')}`))
    pty.emitData(osc('state=working:id=sub/1'))
    expect(c.activity()).toEqual([
      { termId: opened.termId, busy: true, status: { state: 'working', source: 'program' } },
      {
        termId: opened.termId,
        busy: false,
        status: { state: 'blocked', kind: 'permission', msg: 'approve Write: a.ts', source: 'program' },
      },
    ])
    expect(m.list().terminals[0]).toMatchObject({ busy: false, status: { state: 'blocked', kind: 'permission' } })
  })

  it('有 program 记录时输出节奏不改变状态；clear 后退回输出推断', async () => {
    const m = makeManager()
    const c = makeCtx(1)
    const opened = await m.open(req({ agent: { kind: 'claude' } }), c.ctx)
    const pty = ptys[0]!
    pty.emitData(osc('state=done'))
    const before = c.activity().length
    for (let i = 0; i < 20; i++) {
      clock += 100
      pty.emitData('spin')
    }
    // 输出推断已转为 working，但对外仍是 done，不发事件
    expect(c.activity()).toHaveLength(before)
    pty.emitData(osc('state=clear'))
    expect(c.activity().at(-1)).toEqual({ termId: opened.termId, busy: true, status: { state: 'working', source: 'output' } })
  })

  it('133;A 清除进行中的状态，ESC c 清除 done', async () => {
    const m = makeManager()
    const c = makeCtx(1)
    await m.open(req({ agent: { kind: 'codex' } }), c.ctx)
    const pty = ptys[0]!
    pty.emitData(osc('state=working'))
    pty.emitData('\x1b]133;A\x07$ ')
    expect(c.activity().at(-1)).toMatchObject({ busy: false, status: { state: 'idle', source: 'output' } })
    pty.emitData(osc('state=done'))
    pty.emitData('\x1b]133;A\x07$ ')
    expect(c.activity().at(-1)).toMatchObject({ status: { state: 'done', source: 'program' } })
    pty.emitData('\x1bc')
    expect(c.activity().at(-1)).toMatchObject({ status: { state: 'idle', source: 'output' } })
  })

  it('普通终端：无记录时没有状态；有记录才出现，clear 后事件不带 status', async () => {
    const m = makeManager()
    const c = makeCtx(1)
    const opened = await m.open(req(), c.ctx)
    expect(opened.status).toBeUndefined()
    expect(opened.busy).toBeUndefined()
    const pty = ptys[0]!
    for (let i = 0; i < 20; i++) {
      clock += 100
      pty.emitData('spin')
    }
    expect(c.activity()).toEqual([])
    pty.emitData(osc('state=working'))
    expect(m.list().terminals[0]).toMatchObject({ busy: true, status: { state: 'working', source: 'program' } })
    pty.emitData(osc('state=clear'))
    expect(c.activity().at(-1)).toEqual({ termId: opened.termId, busy: false })
    expect(m.list().terminals[0]!.status).toBeUndefined()
  })

  it('进程退出清除自报状态', async () => {
    const m = makeManager()
    const c = makeCtx(1)
    await m.open(req(), c.ctx)
    ptys[0]!.emitData(osc('state=working'))
    ptys[0]!.emitExit()
    expect(c.activity().at(-1)).toEqual({ termId: 't-1', busy: false })
  })
})

describe('OSC 7501 查询应答', () => {
  it('普通终端与 Agent 终端都应答，应答不计为用户输入', async () => {
    const m = makeManager()
    const c = makeCtx(1)
    await m.open(req(), c.ctx)
    await m.open(req({ agent: { kind: 'claude' } }), c.ctx)
    ptys[0]!.emitData(osc('?'))
    ptys[1]!.emitData(`x${osc('?')}`)
    expect(ptys[0]!.written).toEqual([PROGRAM_STATUS_QUERY_REPLY])
    expect(ptys[1]!.written).toEqual([PROGRAM_STATUS_QUERY_REPLY])
    // 应答若被当成输入，随后 300ms 内的输出会被当成回显而不计入运行判定
    for (let i = 0; i < 20; i++) {
      clock += 100
      ptys[1]!.emitData('spin')
    }
    expect(c.activity().some((e) => e.busy)).toBe(true)
  })

  it('查询跨分块也能应答', async () => {
    const m = makeManager()
    await m.open(req(), makeCtx(1).ctx)
    ptys[0]!.emitData('\x1b]75')
    ptys[0]!.emitData('01;?\x1b')
    expect(ptys[0]!.written).toEqual([])
    ptys[0]!.emitData('\\')
    expect(ptys[0]!.written).toEqual([PROGRAM_STATUS_QUERY_REPLY])
  })

  it('预热的隐藏终端也应答并记录状态，领取后 info 带 program 状态', async () => {
    const m = makeManager()
    m.prewarm({ cwd: '/work', shell: false, agents: [{ kind: 'claude' }] })
    await settle()
    const hidden = ptys[0]!
    hidden.emitData(osc('?'))
    hidden.emitData(osc('state=idle'))
    expect(hidden.written).toEqual([PROGRAM_STATUS_QUERY_REPLY])
    const c = makeCtx(1)
    const opened = await m.open(req({ agent: { kind: 'claude' } }), c.ctx)
    expect(opened.prewarmed).toBe(true)
    expect(opened.status).toEqual({ state: 'idle', source: 'program' })
    // 隐藏期间没有向任何连接发过事件
    expect(c.activity()).toEqual([])
  })
})

describe('本地地址检测', () => {
  it('新地址发 term.url，去重，info.urls 带最近地址', async () => {
    const m = makeManager()
    const c = makeCtx(1)
    const opened = await m.open(req(), c.ctx)
    const pty = ptys[0]!
    pty.emitData('  \x1b[32m➜\x1b[39m  Local:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m\r\n')
    pty.emitData('  Local:   http://localhost:5173/\r\nNetwork: http://0.0.0.0:5173\r\nhttp://192.168.1.2:5173/\r\n')
    expect(c.urls()).toEqual([
      { termId: opened.termId, url: 'http://localhost:5173/', host: 'localhost', port: 5173 },
      { termId: opened.termId, url: 'http://0.0.0.0:5173/', host: '0.0.0.0', port: 5173 },
    ])
    expect(m.list().terminals[0]!.urls).toEqual(['http://localhost:5173/', 'http://0.0.0.0:5173/'])
    expect(m.attach(opened.termId, 0, c.ctx).urls).toEqual(['http://localhost:5173/', 'http://0.0.0.0:5173/'])
  })

  it('Agent 终端同样检测；未发现地址时 info 不带 urls', async () => {
    const m = makeManager()
    const c = makeCtx(1)
    const opened = await m.open(req({ agent: { kind: 'pi' } }), c.ctx)
    expect(opened.urls).toBeUndefined()
    ptys[0]!.emitData('Listening on http://127.0.0.1:3000\n')
    expect(c.urls()).toMatchObject([{ port: 3000, host: '127.0.0.1' }])
  })

  it('隐藏的预热终端不检测地址', async () => {
    const m = makeManager()
    m.prewarm({ cwd: '/work', shell: true, agents: [] })
    await settle()
    ptys[0]!.emitData('http://localhost:3000/\n')
    const c = makeCtx(1)
    const opened = await m.open(req(), c.ctx)
    expect(opened.urls).toBeUndefined()
    expect(c.urls()).toEqual([])
  })
})

describe('Claude 状态 Hook', () => {
  function hookManager(options: { agentsSkills?: ClaudeAgentsSkills; hibernateMs?: number; version?: string; sessionId?: string; forkClaudeSession?: () => Promise<string> } = {}) {
    const handlers: Array<(event: ClaudeHookEvent) => void> = []
    const released: number[] = []
    const versions: Array<string | undefined> = []
    const piHandlers: Array<(event: PiSessionEvent) => void> = []
    const channel: ClaudeHookChannel = {
      async leasePi(onSession) {
        const index = piHandlers.push(onSession) - 1
        return { args: ['--extension', '/tmp/pi-session.mjs'], env: { QINGCODE_HOOK_TOKEN: `p${index}` }, release: () => released.push(100 + index) }
      },
      async lease(onEvent, leaseOptions) {
        versions.push(leaseOptions?.version)
        const index = handlers.push(onEvent) - 1
        return { args: ['--settings', '/tmp/hooks.json'], env: { QINGCODE_HOOK_TOKEN: `t${index}` }, release: () => released.push(index) }
      },
      close() {},
    }
    const backend: PtyBackendImpl = {
      name: 'python',
      supportsResize: true,
      async spawn(options) {
        const pty = new FakePty(options)
        ptys.push(pty)
        return pty
      },
    }
    const manager = new TerminalManager({
      resolveBackend: async () => backend,
      env: { SHELL: '/bin/bash', PATH: '/usr/bin' },
      randomId: () => String(++ids),
      checkCwd: async () => {},
      flushDelayMs: 5,
      now: () => clock,
      agentLaunch: { newSessionId: () => options.sessionId ?? 'session-1', resolveExecutable: () => '/usr/bin/claude' },
      claudeHooks: channel,
      claudeVersion: async (file) => (file === '/usr/bin/claude' ? options.version ?? '2.1.337' : undefined),
      ...(options.agentsSkills ? { agentsSkills: options.agentsSkills } : {}),
      hibernateMs: options.hibernateMs ?? 30 * 60_000,
      ...(options.forkClaudeSession ? { forkClaudeSession: options.forkClaudeSession } : {}),
    })
    return { manager, handlers, released, versions, piHandlers }
  }

  it('已完成且能续接的 Agent 不再阻塞升级，常规存活计数和用户终端不变', async () => {
    const { manager, handlers } = hookManager()
    const { ctx } = makeCtx(1)
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), ctx)
    const hook = handlers[0]!
    const sessionId = 'session-1'
    hook({ name: 'SessionStart', sessionId })
    manager.write(termId, Buffer.from('hello\r'))
    hook({ name: 'UserPromptSubmit', sessionId })
    clock += 120_000
    expect(manager.blocksUpgrade).toBe(true)
    hook({ name: 'Stop', sessionId })
    expect(manager.blocksUpgrade).toBe(true)
    clock += 60_000
    ptys[0]!.emitData('redraw')
    expect(manager.blocksUpgrade).toBe(false)
    expect(manager.activeCount).toBe(1)
    expect(manager.list().terminals[0]?.alive).toBe(true)
    expect(ptys[0]!.killed).toBe(false)
    manager.setHibernate(0)
    expect(manager.blocksUpgrade).toBe(true)
    manager.setHibernate(30 * 60_000)
    expect(manager.blocksUpgrade).toBe(false)
    await manager.open(req(), ctx)
    expect(manager.blocksUpgrade).toBe(true)
    ptys[1]!.emitExit()
    expect(manager.blocksUpgrade).toBe(false)
    manager.write(termId, Buffer.from('draft'))
    clock += 120_000
    expect(manager.blocksUpgrade).toBe(true)
    manager.shutdown()
  })

  it('Claude 终端主会话仍有定时唤醒时跳过休眠和升级，Stop 空清单解除保护', async () => {
    const sessionId = 'session-1'
    const { manager, handlers } = hookManager({ hibernateMs: 10 * 60_000, sessionId })
    try {
      await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
      const hook = handlers[0]!
      hook({ name: 'UserPromptSubmit', sessionId })
      const stop = parseClaudeHookBody('Stop', JSON.stringify({ session_id: sessionId, session_crons: [{ prompt: 'secret' }] }), true)
      expect(stop).toEqual({ name: 'Stop', sessionId, sessionCrons: 1 })
      hook(stop)
      clock += 60 * 60_000
      await vi.advanceTimersByTimeAsync(60_000)
      expect(ptys[0]!.killed).toBe(false)
      expect(manager.blocksUpgrade).toBe(true)
      hook({ name: 'Stop', sessionId, sessionCrons: 0 })
      clock += 2 * 60_000
      expect(manager.blocksUpgrade).toBe(false)
    } finally {
      manager.shutdown()
    }
  })

  it('本轮结束后后台任务仍在运行：状态带数量，不升级也不休眠，会话记录里结束后恢复', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qn-tasks-'))
    const sessionId = '5b6c29b4-5a8e-4c0c-9d86-0c8bb3ad7e11'
    const project = path.join(dir, 'projects', 'demo')
    const file = path.join(project, `${sessionId}.jsonl`)
    const end = (id: string) => `${JSON.stringify({ type: 'queue-operation', operation: 'enqueue', sessionId,
      content: `<task-notification>\n<task-id>${id}</task-id>\n<status>killed</status>\n<summary>x</summary>\n</task-notification>` })}\n`
    await mkdir(project, { recursive: true })
    await writeFile(file, end('old'))
    const { manager, handlers } = hookManager({ hibernateMs: 10 * 60_000, sessionId })
    try {
      const c = makeCtx(1)
      const { termId } = await manager.open(req({ agent: { kind: 'claude' }, env: { CLAUDE_CONFIG_DIR: dir } }), c.ctx)
      const status = () => manager.list().terminals.find((term) => term.termId === termId)?.status
      const hook = handlers[0]!
      hook({ name: 'UserPromptSubmit', sessionId, transcriptPath: file })
      hook({ name: 'Stop', sessionId, transcriptPath: file, backgroundTasks: ['b1', 'b2'] })
      expect(status()).toEqual({ state: 'done', backgroundTasks: 2, source: 'hook' })
      clock += 60 * 60_000
      await vi.advanceTimersByTimeAsync(60_000)
      expect(ptys[0]!.killed).toBe(false)
      expect(manager.blocksUpgrade).toBe(true)

      await appendFile(file, end('b1'))
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(5000)
        expect(status()?.backgroundTasks).toBe(1)
      })
      await appendFile(file, end('b2'))
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(5000)
        expect(status()).toEqual({ state: 'done', source: 'hook' })
      })
      clock += 2 * 60_000
      expect(manager.blocksUpgrade).toBe(false)
    } finally {
      manager.shutdown()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('排队、审批或重新开始工作会阻止升级', async () => {
    const { manager, handlers } = hookManager()
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
    const hook = handlers[0]!
    const sessionId = 'session-1'
    hook({ name: 'SessionStart', sessionId })
    hook({ name: 'UserPromptSubmit', sessionId })
    hook({ name: 'Stop', sessionId })
    clock += 60_000
    expect(manager.blocksUpgrade).toBe(false)
    const binding = { termId, sessionId }
    const { queue } = await manager.chatRead({ ...binding, queueVersion: '0' })
    const queued = manager.chatQueue({ ...binding, version: queue!.version, action: 'replace', items: [{ text: '待发送', images: [] }] })
    expect(manager.blocksUpgrade).toBe(true)
    manager.chatQueue({ ...binding, version: queued.version, action: 'replace', items: [] })
    hook({ name: 'UserPromptSubmit', sessionId })
    expect(manager.blocksUpgrade).toBe(true)
    hook({ name: 'PermissionRequest', sessionId })
    clock += 120_000
    expect(manager.blocksUpgrade).toBe(true)
    manager.shutdown()
  })

  it('终端聊天首次提交后去掉新对话标记，保留原终端和会话关联', async () => {
    const { manager, handlers } = hookManager()
    const client = makeCtx(1)
    const { termId } = await manager.open(req({ agent: { kind: 'claude', newChat: true } }), client.ctx)
    const hook = handlers[0]!
    const sessionId = 'session-1'
    hook({ name: 'SessionStart', source: 'startup', sessionId })
    hook({ name: 'UserPromptSubmit', agentId: 'child', sessionId })
    expect(manager.list().terminals[0]?.agent?.newChat).toBe(true)
    expect((await manager.chatRead({ termId, sessionId })).newChat).toBe(true)
    hook({ name: 'UserPromptSubmit', sessionId })
    expect((await manager.chatRead({ termId, sessionId })).newChat).toBeUndefined()
    const agent = { kind: 'claude', sessionId }
    expect(client.activity().at(-1)?.agent).toEqual(agent)
    hook({ name: 'Stop', sessionId })
    expect(manager.list().terminals[0]?.agent).toEqual(agent)
    expect(manager.list().terminals[0]).toMatchObject({ termId, terminalChat: true, alive: true })
    manager.shutdown()
  })

  describe('确认完全访问后重启', () => {
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const access = 'fullAccess' as const
    let dir: string
    beforeEach(async () => {
      dir = await mkdtemp(path.join(tmpdir(), 'qn-access-'))
      // 官方 CLI 拒绝以 root 放权，CI 以 root 运行时按沙箱处理。
      if (process.getuid) vi.spyOn(process, 'getuid').mockReturnValue(1000)
    })
    afterEach(async () => {
      vi.restoreAllMocks()
      await rm(dir, { recursive: true, force: true })
    })
    async function start(recorded: boolean) {
      const hooked = hookManager({ sessionId })
      const client = makeCtx(1)
      const { termId, startedAt } = await hooked.manager.open(req({
        agent: { kind: 'claude', newChat: true }, env: { CLAUDE_CONFIG_DIR: dir },
      }), client.ctx)
      hooked.handlers[0]!({ name: 'SessionStart', source: 'startup', sessionId })
      if (recorded) {
        const project = path.join(dir, 'projects', '-work')
        await mkdir(project, { recursive: true })
        await writeFile(path.join(project, sessionId + '.jsonl'),
          JSON.stringify({ uuid: 'u', type: 'user', sessionId, message: { content: '检查改动' } }) + '\n')
      }
      const page = await hooked.manager.chatRead({ termId, sessionId })
      const restart = (revision = page.revision) => hooked.manager.restartFullAccess({ termId, sessionId, revision, access })
      return { ...hooked, client, termId, startedAt, page, restart }
    }
    // 读会话文件用真实 I/O，等到旧 CLI 收到结束信号。
    const killed = () => vi.waitFor(() => expect(ptys[0]!.killed).toBe(true))

    it('等旧 CLI 退出，再在原终端带放权参数续接同一会话', async () => {
      const { manager, handlers, client, termId, startedAt, page, restart } = await start(true)
      expect(page.fullAccess).toBe('restart')
      expect(ptys[0]!.options.args.join(' ')).not.toContain('dangerously')
      ptys[0]!.emitData('old')
      clock += 60_000
      const pending = restart()
      await killed()
      expect(ptys).toHaveLength(1)
      expect(manager.list().terminals[0]).toMatchObject({ termId, alive: true })
      expect(() => manager.write(termId, Buffer.from('x'))).toThrow()
      // 另一端同时续接会等重启完成，不会再起一个 CLI。
      const other = manager.open(req({ agent: { kind: 'claude', from: sessionId }, env: { CLAUDE_CONFIG_DIR: dir } }), makeCtx(2).ctx)
      handlers[0]!({ name: 'SessionEnd', reason: 'other', sessionId })
      ptys[0]!.emitExit()
      await pending
      expect(await other).toMatchObject({ termId, created: false })
      expect(ptys).toHaveLength(2)
      const command = ptys[1]!.options.args.join(' ').replace(/'/g, '')
      expect(command).toContain('--dangerously-skip-permissions')
      expect(command).toContain(`--resume ${sessionId}`)
      expect(ptys[1]!.options.env.CLAUDE_CONFIG_DIR).toBe(dir)
      expect(manager.list().terminals).toHaveLength(1)
      expect(manager.list().terminals[0]).toMatchObject({ termId, startedAt, alive: true, agent: { sessionId } })
      handlers[1]!({ name: 'SessionStart', source: 'resume', sessionId })
      const next = await manager.chatRead({ termId, sessionId })
      expect(next).toMatchObject({ fullAccess: 'granted', writable: true, processStartedAt: clock })
      ptys[1]!.emitData('new')
      const { chunks, lastSeq } = manager.attach(termId, 0, client.ctx)
      const output = chunks.map(({ data }) => Buffer.from(data, 'base64').toString()).join('')
      expect(output).toContain('old\x1bc')
      expect(lastSeq).toBeGreaterThan(1)
      manager.shutdown()
    })

    it('还没有消息的新会话沿用原 id 重新启动', async () => {
      const { manager, restart } = await start(false)
      const pending = restart()
      await killed()
      ptys[0]!.emitExit()
      await pending
      const command = ptys[1]!.options.args.join(' ').replace(/'/g, '')
      expect(command).toContain(`--session-id ${sessionId}`)
      expect(command).not.toContain('--resume')
      expect(manager.list().terminals[0]?.agent).toMatchObject({ sessionId, newChat: true })
      manager.shutdown()
    })

    it('版本过期、运行中或等待审批时拒绝，不结束 CLI', async () => {
      const { manager, handlers, termId, restart } = await start(true)
      await expect(restart('stale')).rejects.toMatchObject({ code: 'params' })
      handlers[0]!({ name: 'UserPromptSubmit', sessionId })
      await expect(restart((await manager.chatRead({ termId, sessionId })).revision)).rejects.toMatchObject({ code: 'params' })
      handlers[0]!({ name: 'PermissionRequest', toolName: 'Bash', sessionId })
      await expect(restart((await manager.chatRead({ termId, sessionId })).revision)).rejects.toMatchObject({ code: 'params' })
      expect(ptys[0]!.killed).toBe(false)
      manager.shutdown()
    })

    it('重启途中关闭终端，不再启动新 CLI', async () => {
      const { manager, termId, restart } = await start(true)
      const pending = restart()
      const failed = expect(pending).rejects.toMatchObject({ code: 'term_exited' })
      await killed()
      manager.close(termId)
      ptys[0]!.emitExit()
      await failed
      expect(ptys).toHaveLength(1)
      expect(manager.list().terminals).toEqual([])
      manager.shutdown()
    })

    it.runIf(!!process.getuid)('root 目标不提供重启', async () => {
      vi.spyOn(process, 'getuid').mockReturnValue(0)
      const { manager, page, restart } = await start(true)
      expect(page.fullAccess).toBeUndefined()
      await expect(restart()).rejects.toMatchObject({ code: 'params' })
      manager.shutdown()
    })
  })

  it('未收到提交事件时，读到首条用户历史也会结束新对话占位', async () => {
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { manager } = hookManager({ sessionId })
    const dir = await mkdtemp(path.join(tmpdir(), 'qn-first-'))
    const client = makeCtx(1)
    try {
      const { termId } = await manager.open(req({
        agent: { kind: 'claude', newChat: true }, env: { CLAUDE_CONFIG_DIR: dir },
      }), client.ctx)
      const project = path.join(dir, 'projects', '-work')
      await mkdir(project, { recursive: true })
      const file = path.join(project, sessionId + '.jsonl')
      await writeFile(file, '')
      await manager.chatRead({ termId, sessionId })
      expect(manager.list().terminals[0]?.agent?.newChat).toBe(true)
      await appendFile(file, JSON.stringify({ uuid: 'u', type: 'user', sessionId, message: { content: '最近的代码修改' } }) + '\n')
      await manager.chatRead({ termId, sessionId })
      expect(client.activity().at(-1)?.agent).toEqual({ kind: 'claude', sessionId })
      expect(manager.list().terminals[0]?.agent?.newChat).toBeUndefined()
    } finally {
      manager.shutdown()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each([['2.1.333', undefined], ['2.1.347', 400_000]])('CLI %s 按版本估算自动压缩窗口，状态栏读数优先', async (version, fallback) => {
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { manager } = hookManager({ sessionId, version })
    const dir = await mkdtemp(path.join(tmpdir(), 'qn-context-'))
    try {
      const { termId } = await manager.open(req({ agent: { kind: 'claude' }, env: { CLAUDE_CONFIG_DIR: dir } }), makeCtx(1).ctx)
      const project = path.join(dir, 'projects', '-work')
      await mkdir(project, { recursive: true })
      await writeFile(path.join(project, sessionId + '.jsonl'), JSON.stringify({ uuid: 'a', type: 'assistant', sessionId,
        message: { model: 'claude-opus-5-5', content: 'ok', usage: { input_tokens: 265_200, output_tokens: 10 } } }) + '\n')
      const page = await manager.chatRead({ termId, sessionId })
      expect(page.tokenUsage?.autoCompactWindow).toBe(fallback)
      expect(page.contextLimits).toBeUndefined()
      const reading = { inputTokens: 265_200, usedPercent: 53, contextWindowSize: 1_000_000 }
      manager.ingestStatusLine({ ...reading, sessionId: '79f01ea0-0ec4-416c-8692-803ff6c76c93' })
      expect((await manager.chatRead({ termId, sessionId, after: page.after })).contextLimits).toBeUndefined()
      manager.ingestStatusLine({ ...reading, sessionId })
      expect((await manager.chatRead({ termId, sessionId, after: page.after })).contextLimits)
        .toEqual({ modelContextWindow: 1_000_000, autoCompactWindow: 500_000 })
    } finally {
      manager.shutdown()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('续接历史会话时首屏没有模型、SessionStart 也不带模型，仍从会话记录补上', async () => {
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { manager, handlers } = hookManager({ sessionId })
    const dir = await mkdtemp(path.join(tmpdir(), 'qn-resume-model-'))
    try {
      const project = path.join(dir, 'projects', '-work')
      await mkdir(project, { recursive: true })
      const file = path.join(project, sessionId + '.jsonl')
      const row = (uuid: string, type: string, message: object) => JSON.stringify({ uuid, type, sessionId, message }) + '\n'
      const reply = row('a', 'assistant', { model: 'claude-opus-5-5', content: 'ok' })
      await writeFile(file, reply + Array.from({ length: 100 }, (_, i) => row('u' + i, 'user', { content: '正文' })).join(''))
      const { termId } = await manager.open(req({ agent: { kind: 'claude', from: sessionId }, env: { CLAUDE_CONFIG_DIR: dir } }), makeCtx(1).ctx)
      const page = await manager.chatRead({ termId, sessionId, quick: true })
      expect(page.entries.some((entry) => entry.kind === 'assistant')).toBe(false)
      expect(page.model).toBe('claude-opus-5-5')
      // 打开页面早于 CLI 启动完成：SessionStart 作废先前读数后，增量里没有新回复。
      handlers[0]!({ name: 'SessionStart', sessionId, source: 'resume' })
      expect((await manager.chatRead({ termId, sessionId, after: page.after })).model).toBe('claude-opus-5-5')
      handlers[0]!({ name: 'SessionStart', sessionId, source: 'resume', model: 'claude-sonnet-5-5' })
      expect((await manager.chatRead({ termId, sessionId, after: page.after })).model).toBe('claude-sonnet-5-5')
    } finally {
      manager.shutdown()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('MessageDisplay 更新临时正文并通知聊天，不改变输入版本和运行状态，结束后撤下', async () => {
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { manager, handlers } = hookManager({ sessionId })
    const dir = await mkdtemp(path.join(tmpdir(), 'qn-live-'))
    const { ctx } = makeCtx(1)
    const events: unknown[] = []
    ctx.emit = (name, payload) => { if (name === 'term.chatChanged') events.push(payload) }
    try {
      const { termId } = await manager.open(req({ agent: { kind: 'claude' }, env: { CLAUDE_CONFIG_DIR: dir } }), ctx)
      const emit = handlers.at(-1)!
      emit({ name: 'UserPromptSubmit', sessionId })
      await vi.advanceTimersByTimeAsync(200)
      events.length = 0
      const before = await manager.chatRead({ termId, sessionId })
      emit({ name: 'MessageDisplay', sessionId: '79f01ea0-0ec4-416c-8692-803ff6c76c93', delta: { messageId: 'x', index: 0, text: '别的会话' } })
      emit({ name: 'MessageDisplay', sessionId, delta: { messageId: 'm', index: 0, text: '第一行\n' } })
      emit({ name: 'MessageDisplay', sessionId, delta: { messageId: 'm', index: 1, text: '第二行' } })
      await vi.advanceTimersByTimeAsync(200)
      expect(events).toEqual([{ termId, sessionId }])
      const page = await manager.chatRead({ termId, sessionId })
      expect(page.liveReply).toEqual({ id: 'm', text: '第一行\n第二行' })
      expect(page).toMatchObject({ revision: before.revision, status: before.status })
      emit({ name: 'Stop', sessionId })
      expect((await manager.chatRead({ termId, sessionId })).liveReply).toBeUndefined()
    } finally {
      manager.shutdown()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('主记录和子目录变化均唤醒原订阅，补读沿用游标，脱离和换绑停止通知', async () => {
    vi.useRealTimers()
    const dir = await mkdtemp(path.join(tmpdir(), 'qn-watch-'))
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const project = path.join(dir, 'projects', '-work')
    const children = path.join(project, sessionId, 'subagents')
    const file = path.join(project, sessionId + '.jsonl')
    const { ctx } = makeCtx(1)
    const events: unknown[] = []
    ctx.emit = (name, payload) => { if (name === 'term.chatChanged') events.push(payload) }
    try {
      await mkdir(children, { recursive: true })
      await writeFile(file, '')
      const { termId } = await manager.open(req({ agent: { kind: 'claude' }, env: { CLAUDE_CONFIG_DIR: dir } }), ctx)
      handlers[0]!({ name: 'SessionStart', sessionId })
      const binding = { termId, sessionId }
      // Hook 换了输入版本，不依赖文件监听也会通知一次补读。
      await vi.waitFor(() => expect(events).toEqual([binding]))
      events.length = 0
      const page = await manager.chatRead(binding)
      expect(page.tokenUsage).toBeNull()
      expect(page.chatEvents).toBe(true)
      await vi.waitFor(() => expect(events).toEqual([binding]))
      await appendFile(file, JSON.stringify({ uuid: 'new', type: 'user', sessionId, message: { content: '已追加' } }) + '\n')
      await vi.waitFor(() => expect(events).toHaveLength(2))
      expect((await manager.chatRead({ ...binding, after: page.after })).entries[0]).toMatchObject({ text: '已追加' })
      await writeFile(path.join(children, 'agent-child.jsonl'), '{}\n')
      await vi.waitFor(() => expect(events).toHaveLength(3))
      manager.detach(termId, ctx)
      manager.attach(termId, 0, ctx)
      await appendFile(file, '{}\n')
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(events).toHaveLength(3)
      await manager.chatRead(binding)
      const next = '79f01ea0-0ec4-416c-8692-803ff6c76c93'
      handlers[0]!({ name: 'SessionStart', sessionId: next })
      await new Promise((resolve) => setTimeout(resolve, 200))
      // 换绑后只为新会话通知，旧会话的监听已停止。
      expect(events.slice(3)).toEqual([{ termId, sessionId: next }])
    } finally {
      manager.shutdown()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('电脑和手机同时续接同一 Claude 会话只领取一个进程，分支独立', async () => {
    const { manager } = hookManager()
    const from = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const open = (id: number, fork = false) => manager.open(req({
      termId: 'term-' + id, agent: { kind: 'claude', from, fork },
    }), makeCtx(id).ctx)
    const [a, b] = await Promise.all([open(1), open(2)])
    expect(b).toMatchObject({ termId: a.termId, created: false })
    expect((await open(3)).termId).toBe(a.termId)
    expect((await open(4, true)).termId).not.toBe(a.termId)
    expect(ptys).toHaveLength(2)
    manager.shutdown()
  })

  it('Claude 分支首发前显示来源会话的模型，并带上来源终端当前的思考强度', async () => {
    const from = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c93'
    const { manager, handlers } = hookManager({ sessionId, version: '2.1.351' })
    const dir = await mkdtemp(path.join(tmpdir(), 'qn-branch-model-'))
    const env = { CLAUDE_CONFIG_DIR: dir }
    try {
      const project = path.join(dir, 'projects', '-work')
      await mkdir(project, { recursive: true })
      const row = (uuid: string, type: string, message: object) =>
        JSON.stringify({ uuid, type, sessionId: from, timestamp: '2026-12-16T00:00:00.000Z', message }) + '\n'
      await writeFile(path.join(project, `${from}.jsonl`), row('u1', 'user', { content: '问题' }) +
        row('a1', 'assistant', { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: '回答' }] }))

      await manager.open(req({ agent: { kind: 'claude', from }, env }), makeCtx(1).ctx)
      handlers[0]!({ name: 'SessionStart', source: 'resume', sessionId: from })
      handlers[0]!({ name: 'Stop', sessionId: from, effort: 'high' })
      const { termId } = await manager.open(req({ agent: { kind: 'claude', from, fork: true }, env }), makeCtx(2).ctx)
      expect(ptys[1]!.options.args.at(-1)?.replace(/'/g, '')).toContain('--effort high')

      const binding = { termId, sessionId }
      expect(await manager.chatRead(binding)).toMatchObject({ inheritedHistory: true, model: 'claude-sonnet-5-5' })
      // CLI 的分支 SessionStart 不带模型，会清掉之前的读数，需要重新读取。
      handlers[1]!({ name: 'SessionStart', source: 'fork', sessionId })
      expect(await manager.chatRead(binding)).toMatchObject({ inheritedHistory: true, model: 'claude-sonnet-5-5' })
    } finally {
      manager.shutdown()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('Claude 分支首发前可翻阅来源历史，首发后切换到分支记录且消息不重复', async () => {
    const from = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c93'
    const { manager, handlers } = hookManager({ sessionId })
    const dir = await mkdtemp(path.join(tmpdir(), 'qn-branch-history-'))
    const project = path.join(dir, 'projects', '-work')
    const sourceFile = path.join(project, `${from}.jsonl`)
    const branchFile = path.join(project, `${sessionId}.jsonl`)
    const rows = Array.from({ length: 450 }, (_, i) => ({ uuid: `u${i}`, type: 'user', message: { content: `历史 ${i}` } }))
    const jsonl = (id: string, messages: typeof rows) => messages.map((row) => JSON.stringify({ ...row, sessionId: id }) + '\n').join('')
    const later = { uuid: 'source-only', type: 'user', message: { content: '只在来源发送' } }
    try {
      await mkdir(project, { recursive: true })
      const unfinished = jsonl(from, [later]).slice(0, -1)
      await writeFile(sourceFile, jsonl(from, rows) + unfinished)
      const { termId } = await manager.open(req({
        agent: { kind: 'claude', from, fork: true }, env: { CLAUDE_CONFIG_DIR: dir },
      }), makeCtx(1).ctx)
      const binding = { termId, sessionId }
      // CLI 启动期间先显示来源历史，会话确认前不能输入。
      const starting = await manager.chatRead(binding)
      expect(starting).toMatchObject({ writable: false, deliveryCheck: false, inheritedHistory: true })
      expect(starting.unavailable).toBeUndefined()
      expect(starting.entries.at(-1)?.id).toBe('u449')
      await appendFile(sourceFile, '\n')
      handlers[0]!({ name: 'SessionStart', source: 'resume', sessionId })
      const first = await manager.chatRead(binding)
      expect(first).toMatchObject({ writable: true, deliveryCheck: false, inheritedHistory: true, after: expect.any(String), before: expect.any(String) })
      expect(first.incompleteTail).toBeUndefined()
      expect(first.entries.length).toBeGreaterThan(0)
      expect(first.entries.map(({ id }) => id)).toEqual(rows.slice(-first.entries.length).map(({ uuid }) => uuid))

      // --name 可提前创建只有元数据的分支文件，聊天仍展示继承的历史。
      await writeFile(branchFile, JSON.stringify({ type: 'custom-title', sessionId, customTitle: '历史（分支）' }) + '\n')
      expect(await manager.chatRead({ ...binding, after: first.after })).toMatchObject({ entries: [], after: first.after })
      const older = await manager.chatRead({ ...binding, before: first.before })
      expect(older.entries.length).toBeGreaterThan(0)
      expect(older.entries.map(({ id }) => id))
        .toEqual(rows.slice(-first.entries.length - older.entries.length, -first.entries.length).map(({ uuid }) => uuid))
      manager.attach(termId, 0, makeCtx(2).ctx)
      expect((await manager.chatRead({ ...binding, projectRoot: '/work' })).entries).toEqual(first.entries)

      const own = { uuid: 'branch-only', type: 'user', message: { content: '分支首发' } }
      await appendFile(branchFile, jsonl(sessionId, [...rows, own]))
      const updated = await manager.chatRead({ ...binding, after: first.after })
      expect(updated).toMatchObject({ reset: true, deliveryCheck: true })
      expect(updated.inheritedHistory).toBeUndefined()
      expect(updated.entries.map(({ id }) => id)).toEqual([...rows, own].slice(-updated.entries.length).map(({ uuid }) => uuid))
      expect(await manager.chatRead({ ...binding, after: updated.after })).toMatchObject({ entries: [], after: updated.after })
    } finally {
      manager.shutdown()
      await rm(dir, { recursive: true, force: true })
    }
  })

  // 取自 Claude Code 2.1.356（Windows ConPTY）与 2.1.341（Linux）任务详情的实际输出。
  it.each<[string, string[], boolean]>([
    ['只有运行时长在变', ['\b9', '\b10s', '\x1b[24;14H1', '\x1b[24;13H1m 0s', '\x1b[H\r\x1b[12C\x1b[23B4\x1b[30;1H'], true],
    ['任务已结束', ['\b9', '\x1b[23;13Hcompleted'], false],
    ['面板已收起', ['\x1b[20;1H\x1b[J'], false],
    ['输出有更新', ['\b9', '\x1b[26;3Hready'], false],
  ])('核对详情后%s时，停止键按画面是否改变放行', async (_, redraws, accepted) => {
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { manager, handlers } = hookManager({ sessionId, version: '2.1.356' })
    try {
      const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
      handlers[0]!({ name: 'SessionStart', sessionId })
      const binding = { termId, sessionId, sendId: 'stop' }
      let { revision } = await manager.chatRead(binding)
      revision = manager.chatInput({ ...binding, revision, action: 'command', text: '/tasks' }).revision
      revision = manager.chatInput({ ...binding, revision, action: 'submit' }).revision
      // 等输出按合并时限落入缓冲，每次重绘各占一帧。
      const draw = async (data: string) => {
        ptys[0]!.emitData(data)
        await vi.advanceTimersByTimeAsync(20)
        return (await manager.attach(termId, 0, makeCtx(1).ctx)).lastSeq
      }
      const screenSeq = await draw('▔'.repeat(20) + '\r\n  Runtime:  8s')
      let latest = screenSeq
      for (const data of redraws) latest = await draw(data)
      expect(screenSeq).toBeGreaterThan(0)
      expect(latest).toBe(screenSeq + redraws.length)
      const press = (action: 'taskStop' | 'taskOpen') => manager.chatInput({ ...binding, revision, action, screenSeq })
      // 其他按键仍只认最新一帧。
      expect(() => press('taskOpen')).toThrow()
      if (accepted) press('taskStop')
      else expect(() => press('taskStop')).toThrow()
    } finally {
      manager.shutdown()
    }
  })

  it('技能仅按绑定项目和配置目录发现，隐藏同名禁用项、认证与保留命令，接管后旧清单失效', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'qn-terminal-skills-'))
    const config = path.join(cwd, 'custom')
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const skill = async (base: string, name: string, extra = '') => {
      const dir = path.join(base, 'skills', name)
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, 'SKILL.md'), '---\ndescription: test\n' + extra + '\n---\nbody')
    }
    try {
      const repo = path.join(cwd, '.claude')
      await skill(repo, 'qn-package', 'argument-hint: "[target]"\ndisable-model-invocation: true')
      await skill(repo, 'hidden', 'user-invocable: false # background only')
      await skill(config, 'hidden')
      await skill(config, 'personal')
      for (const name of ['login', 'logout', 'rewind', 'permissions', 'model', 'fast', 'hooks']) await skill(repo, name)
      const { termId } = await manager.open(req({ cwd, agent: { kind: 'claude' }, env: { CLAUDE_CONFIG_DIR: config } }), makeCtx(1).ctx)
      handlers[0]!({ name: 'SessionStart', sessionId })
      const binding = { termId, sessionId }
      const { revision, skills } = await manager.chatRead(binding)
      expect(skills).toBeUndefined()
      const input = { ...binding, revision, sendId: 'a', action: 'skill', text: '/qn-package all\n第二行' } as const
      expect(() => manager.chatInput(input)).toThrow()
      const list = await manager.chatRead({ ...binding, includeSkills: true })
      expect(list.skills).toEqual([
        { name: 'personal', scope: 'user', description: 'test', path: path.join(config, 'skills', 'personal', 'SKILL.md'), multilineArgs: true, modelInvocable: true },
        { name: 'qn-package', scope: 'repo', description: 'test', path: path.join(repo, 'skills', 'qn-package', 'SKILL.md'), argumentHint: '[target]', multilineArgs: true, modelInvocable: false },
      ])
      for (const text of ['/login', '/hidden', '/unknown', '/qn-package /logout', '/qn-package\n/login', '/qn-package\x1b', '/model']) {
        expect(() => manager.chatInput({ ...input, text })).toThrow()
      }
      expect(() => manager.chatInput({ ...input, action: 'paste' })).toThrow()
      const ack = manager.chatInput(input)
      expect(() => manager.chatInput({ ...input, ...ack, action: 'paste', text: 'extra' })).toThrow()
      const sent = manager.chatInput({ ...binding, ...ack, sendId: input.sendId, action: 'submit' })
      expect(ptys[0]!.written).toEqual(['\x1b[200~/qn-package \x1b[201~\x1b[200~all\n第二行\x1b[201~', '\r'])
      expect(() => manager.chatInput({ ...input, ...sent })).toThrow()
      await manager.chatRead({ ...binding, includeSkills: true })
      manager.write(termId, Buffer.from('input'))
      const taken = await manager.chatRead(binding)
      expect(() => manager.chatInput({ ...input, revision: taken.revision })).toThrow()
    } finally {
      manager.shutdown()
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it.each(['完成', '补发提交 Hook', '被停止', '没有运行'])('聊天发出的技能自成一轮：%s，排队标识只在正常结束后放行', async (result) => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'qn-terminal-skill-turn-'))
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    try {
      const dir = path.join(cwd, '.claude', 'skills', 'review-all')
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, 'SKILL.md'), '---\ndescription: test\n---\nbody')
      const { termId } = await manager.open(req({ cwd, agent: { kind: 'claude' }, env: { CLAUDE_CONFIG_DIR: path.join(cwd, 'custom') } }), makeCtx(1).ctx)
      const binding = { termId, sessionId }
      const read = () => manager.chatRead({ ...binding, queueVersion: '0' })
      const emit = (name: ClaudeHookEvent['name']) => handlers[0]!({ name, sessionId })
      emit('SessionStart')
      emit('UserPromptSubmit')
      emit('Stop')
      const previous = (await read()).queueTurn
      const { revision } = await manager.chatRead({ ...binding, includeSkills: true })
      const ack = manager.chatInput({ ...binding, revision, sendId: 'skill', action: 'skill', text: '/review-all' })
      expect((await read()).queueTurn).toBeUndefined()
      manager.chatInput({ ...binding, ...ack, sendId: 'skill', action: 'submit' })
      // 上一轮的完成状态还在，技能尚未运行，不能放行。
      const sent = await read()
      const turn = sent.queuePendingTurn
      expect(sent.queueTurn).toBeUndefined()
      expect(turn).toBeTruthy()
      expect(turn).not.toBe(previous)
      if (result === '没有运行') {
        vi.advanceTimersByTime(20_000)
        const expired = await read()
        expect(expired.queueTurn ?? expired.queuePendingTurn).toBeUndefined()
        return
      }
      ptys[0]!.emitData('\x1b]0;⠋ Review\x07')
      if (result === '补发提交 Hook') emit('UserPromptSubmit')
      expect(await read()).toMatchObject({ status: { state: 'working' }, queueTurn: turn })
      vi.advanceTimersByTime(30_000)
      emit('PreToolUse')
      emit('PostToolUse')
      expect((await read()).queueTurn).toBe(turn)
      if (result === '被停止') {
        manager.chatInput({ ...binding, sendId: 'stop', revision: (await read()).revision, action: 'stop' })
      } else emit('Stop')
      ptys[0]!.emitData('\x1b]0;✳ Claude\x07')
      const after = await read()
      expect(after.queueTurn).toBe(result === '被停止' ? undefined : turn)
      expect(after.queuePendingTurn).toBeUndefined()
    } finally {
      manager.shutdown()
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('插入中断并确认空闲后可用同一发送 ID 提交技能，运行中不接受', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'qn-terminal-skill-insert-'))
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    try {
      const dir = path.join(cwd, '.claude', 'skills', 'review-all')
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, 'SKILL.md'), '---\ndescription: test\n---\nbody')
      const { termId } = await manager.open(req({ cwd, agent: { kind: 'claude' }, env: { CLAUDE_CONFIG_DIR: path.join(cwd, 'custom') } }), makeCtx(1).ctx)
      const binding = { termId, sessionId }
      handlers[0]!({ name: 'UserPromptSubmit', sessionId })
      ptys[0]!.emitData('\x1b]0;◐ hi\x07')
      const list = await manager.chatRead({ ...binding, includeSkills: true })
      const skill = { ...binding, sendId: 'insert', action: 'skill', text: '/review-all 参数' } as const
      expect(() => manager.chatInput({ ...skill, revision: list.revision })).toThrow()
      const { revision } = manager.chatInput({ ...binding, revision: list.revision, sendId: 'insert', action: 'insert' })
      ptys[0]!.emitData('\x1b]0;✳ hi\x07')
      await vi.advanceTimersByTimeAsync(100)
      // 中断换了输入版本，须重新读取技能。
      expect(() => manager.chatInput({ ...skill, revision })).toThrow()
      expect(await manager.chatRead({ ...binding, includeSkills: true })).toMatchObject({ revision, status: { state: 'idle', source: 'hook' } })
      const ack = manager.chatInput({ ...skill, revision })
      manager.chatInput({ ...binding, ...ack, sendId: 'insert', action: 'submit' })
      expect(ptys[0]!.written).toEqual(['\x1b', '\x1b[200~/review-all \x1b[201~\x1b[200~参数\x1b[201~', '\r'])
    } finally {
      manager.shutdown()
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('回车在写入前被拒绝时给出明确错误码，已写出过的同一发送不给', async () => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
    handlers[0]!({ name: 'SessionStart', sessionId })
    const base = { termId, sessionId, sendId: 'mine' } as const
    const paste = async () => manager.chatInput({ ...base, revision: (await manager.chatRead({ termId, sessionId })).revision, action: 'paste', text: '继续' })
    const first = await paste()
    manager.write(termId, Buffer.from('x'))
    const rejected = expect.objectContaining({ code: 'term_input_rejected' })
    expect(() => manager.chatInput({ ...base, ...first, action: 'submit' })).toThrow(rejected)
    const second = await paste()
    manager.chatInput({ ...base, ...second, action: 'submit' })
    // 响应丢失后重复请求：第一次已经写出，不能说没有提交。
    expect(() => manager.chatInput({ ...base, ...second, action: 'submit' })).toThrow(expect.objectContaining({ code: 'params' }))
    expect(ptys[0]!.written.filter((data) => data === '\r')).toHaveLength(1)
    manager.shutdown()
  })

  it('权限切换只写一次 Shift+Tab，拒绝附加文本、手动接管、未提交输入及审批期间的切换', async () => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
    handlers[0]!({ name: 'SessionStart', sessionId })
    const read = () => manager.chatRead({ termId, sessionId })
    const page = await read()
    expect(page.permissionCycle).toBe(true)
    const cycle = { termId, sessionId, sendId: 'mode', action: 'cyclePermission', revision: page.revision } as const
    expect(() => manager.chatInput({ ...cycle, text: 'x' })).toThrow()
    const ack = manager.chatInput(cycle)
    expect(() => manager.chatInput(cycle)).toThrow()
    manager.write(termId, Buffer.from('\x1b[Z'))
    expect(() => manager.chatInput({ ...cycle, ...ack })).toThrow()
    const { revision, pathMessages } = await read()
    expect(pathMessages).toBe(true)
    expect(() => manager.chatInput({ ...cycle, revision, action: 'paste', text: '/login' })).toThrow()
    const paste = manager.chatInput({ ...cycle, revision, action: 'paste', text: '/src/a.ts 有问题' })
    expect(() => manager.chatInput({ ...cycle, ...paste })).toThrow()
    for (const name of ['UserPromptSubmit', 'PermissionRequest'] as const) {
      handlers[0]!({ name, sessionId })
      const { revision } = await read()
      expect(() => manager.chatInput({ ...cycle, revision })).toThrow()
    }
    expect(ptys[0]!.written).toEqual(['\x1b[Z', '\x1b[Z', '\x1b[200~/src/a.ts 有问题\x1b[201~'])
    manager.shutdown()
  })

  it('终端聊天跨输入版本保留初始强度，主轮 Hook 更新实际档位，手动接管后失效', async () => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
    const read = () => manager.chatRead({ termId, sessionId })
    const hook = handlers[0]!
    hook({ name: 'SessionStart', sessionId, model: 'claude-opus-5-5' })
    const start = await read()
    hook({ name: 'UserPromptSubmit', sessionId })
    const working = await read()
    expect(working.revision).not.toBe(start.revision)
    expect(working.effortRevision).toBe(start.effortRevision)
    hook(parseClaudeHookBody('PreToolUse', JSON.stringify({ session_id: sessionId, effort: { level: 'high' } }), true))
    expect((await read()).effort).toBe('high')
    hook({ name: 'PostToolUse', agentId: 'child', sessionId, effort: 'max' })
    expect((await read()).effort).toBe('high')
    hook({ name: 'Stop', sessionId, effort: 'medium' })
    const done = await read()
    expect(done.effort).toBe('medium')
    expect(ptys[0]!.written).toEqual([])
    manager.write(termId, Buffer.from('/'))
    const manual = await read()
    expect(manual.effortRevision).not.toBe(done.effortRevision)
    expect(manual.effort).toBeUndefined()
    manager.shutdown()
  })

  it('审批需同一 Hook、输入版本和已渲染的输出序号。两端竞争、未刷出的新屏幕及手动接管后均不补发', async () => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
    const hook = handlers[0]!
    const pty = ptys[0]!
    hook({ name: 'SessionStart', sessionId })
    hook({ name: 'PermissionRequest', sessionId, toolName: 'Write' })
    pty.emitData('Create file\rDo you want to create test.txt?\r❯ 1. Yes\r  2. No\rtab to amend · esc to cancel')
    await vi.advanceTimersByTimeAsync(10)
    const read = () => manager.chatRead({ termId, sessionId })
    const page = await read()
    expect(page.decision?.kind).toBe('permission')
    const p = { termId, sessionId, action: 'respond' as const, sendId: 'one', revision: page.revision, decisionSeq: page.decision!.seq, text: '2' }
    for (const text of ['1\r', 'text:hello', 'confirm', '0', 'stay', 'submitText']) {
      expect(() => manager.chatInput({ ...p, text })).toThrow()
    }
    pty.emitData('redraw')
    expect(() => manager.chatInput(p)).toThrow()
    const current = await read()
    p.decisionSeq = current.decision!.seq
    manager.chatInput(p)
    expect(() => manager.chatInput({ ...p, sendId: 'two' })).toThrow()
    expect(pty.written).toEqual(['2'])
    expect((await read()).decision).toBeUndefined()
    hook({ name: 'PreToolUse', sessionId, toolName: 'AskUserQuestion' })
    pty.emitData('Ask · test')
    await vi.advanceTimersByTimeAsync(10)
    const question = await read()
    expect(question.decision?.kind).toBe('question')
    manager.write(termId, Buffer.from('1'))
    expect(() => manager.chatInput({ ...p, revision: question.revision, decisionSeq: question.decision!.seq })).toThrow()
    expect((await read()).decision).toBeUndefined()
    expect(pty.written).toEqual(['2', '1'])
    manager.shutdown()
  })

  it.each([
    ['只有圆点在闪烁', ['\x1b[37m\x1b[2m\r●', '\x1b[m\r ', '\x1b[?25l\x1b[m\x1b[37m\x1b[2m\x1b[16;1H●\x1b[26;3H\x1b[?25h'], true],
    ['选中项已移动', ['\x1b[m\r ', '\x1b[4;3H❯'], false],
    ['面板已清除', ['\r●', '\x1b[12;1H\x1b[J'], false],
    ['文字被擦掉', ['\x1b[4;3H      '], false],
  ])('核对提问卡片后%s时，按面板是否改变决定能否作答，同一次回答不会写出两次', async (_, redraws, accepted) => {
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { manager, handlers } = hookManager()
    try {
      const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
      const pty = ptys[0]!
      handlers[0]!({ name: 'SessionStart', sessionId })
      handlers[0]!({ name: 'PreToolUse', sessionId, toolName: 'AskUserQuestion' })
      const draw = async (data: string) => {
        pty.emitData(data)
        await vi.advanceTimersByTimeAsync(20)
      }
      await draw('Ask · 水果')
      const read = () => manager.chatRead({ termId, sessionId })
      const page = await read()
      const p = { termId, sessionId, action: 'respond' as const, sendId: 'one', revision: page.revision, decisionSeq: page.decision!.seq, text: '2' }
      for (const data of redraws) await draw(data)
      expect((await read()).decision!.seq).toBe(p.decisionSeq + redraws.length)
      if (accepted) manager.chatInput(p)
      expect(() => manager.chatInput(p)).toThrow()
      expect(pty.written).toEqual(accepted ? ['2'] : [])
      // 作答后没有新画面就不再提供凭据。
      if (accepted) expect((await read()).decision).toBeUndefined()
    } finally {
      manager.shutdown()
    }
  })

  it('恢复方式菜单早于会话确认也可作答，其他聊天输入仍被拒绝，会话确认后菜单保持到作答', async () => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { ctx } = makeCtx(1)
    const changed = vi.spyOn(ctx, 'emit')
    const { termId } = await manager.open(req({ agent: { kind: 'claude', from: sessionId } }), ctx)
    const pty = ptys[0]!
    const read = () => manager.chatRead({ termId, sessionId })
    expect((await read()).decision).toBeUndefined()
    pty.emitData('This session is 1h 14m old and 327.8k tokens.\r\n❯ 1. Resume from summary (instant, recommended)\r\n' +
      "  2. Resume full session as-is\r\n  3. Don't ask again\r\nenter to confirm · esc to cancel")
    await vi.advanceTimersByTimeAsync(3000)
    expect(changed).toHaveBeenCalledWith('term.chatChanged', { termId, sessionId })
    const page = await read()
    expect(page).toMatchObject({ writable: false, decision: { kind: 'menu' } })
    const p = { termId, sessionId, action: 'respond' as const, sendId: 'one', revision: page.revision, decisionSeq: page.decision!.seq, text: '1' }
    expect(() => manager.chatInput({ ...p, text: 'cancel' })).toThrow()
    expect(() => manager.chatInput({ termId, sessionId, action: 'paste', sendId: 'x', revision: page.revision, text: '你好' })).toThrow()
    handlers[0]!({ name: 'SessionStart', source: 'resume', sessionId })
    const confirmed = await read()
    expect(confirmed.decision?.kind).toBe('menu')
    expect(() => manager.chatInput(p)).toThrow()
    manager.chatInput({ ...p, revision: confirmed.revision })
    expect(pty.written).toEqual(['1'])
    expect((await read()).decision).toBeUndefined()
    manager.shutdown()
  })

  it('信任菜单早于会话确认，聊天移动光标后核对重绘再确认', async () => {
    const { manager } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { ctx } = makeCtx(1)
    const { termId } = await manager.open(req({ agent: { kind: 'claude', from: sessionId } }), ctx)
    const pty = ptys[0]!
    const read = () => manager.chatRead({ termId, sessionId })
    pty.emitData('Trust this repository?\r\n│ D:/code/app\r\nFiles here can run code without asking. Learn more\r\n' +
      '❯ No, exit\r\n  Yes, I trust this repository\r\nenter to confirm · esc to cancel')
    await vi.advanceTimersByTimeAsync(3000)
    const page = await read()
    expect(page).toMatchObject({ writable: false, decision: { kind: 'trust' } })
    const p = { termId, sessionId, action: 'respond' as const, sendId: 'one', revision: page.revision, decisionSeq: page.decision!.seq, text: 'down' }
    expect(() => manager.chatInput({ ...p, text: 'confirm' })).toThrow()
    const { revision } = manager.chatInput(p)
    pty.emitData('\x1b[4;1H  No, exit\x1b[5;1H❯ Yes, I trust this repository')
    await vi.advanceTimersByTimeAsync(10)
    const moved = await read()
    expect(moved).toMatchObject({ revision, decision: { kind: 'trust' } })
    manager.chatInput({ ...p, text: 'confirm', revision, decisionSeq: moved.decision!.seq })
    expect(pty.written).toEqual(['\x1b[B', '\r'])
    expect((await read()).decision).toBeUndefined()
    manager.shutdown()
  })

  it('聊天面板只在原版本写入，OSC 报告审批即使同一块内已解除也会中断按键', async () => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
    handlers[0]!({ name: 'SessionStart', sessionId })
    const { revision, commandPicker } = await manager.chatRead({ termId, sessionId })
    expect(commandPicker).toBe(true)
    const binding = { termId, sessionId, sendId: 'effort' }
    const paste = manager.chatInput({ ...binding, revision, action: 'command', text: '/effort' })
    const submit = manager.chatInput({ ...binding, ...paste, action: 'submit' })
    const pty = ptys[0]!
    pty.emitData('▔▔▔▔▔▔▔▔\rEffort\r‹ high ›\r←/→ to adjust · s to use this session only · enter to save · esc to cancel')
    const moved = manager.chatInput({ ...binding, ...submit, action: 'effortLeft' })
    pty.emitData(osc('state=blocked:kind=permission') + osc('state=idle') + '‹ medium ›')
    const page = await manager.chatRead({ termId, sessionId })
    expect(page.revision).not.toBe(moved.revision)
    expect(() => manager.chatInput({ ...binding, revision: page.revision, action: 'effortSession' })).toThrow()
    expect(pty.written).toEqual(['\x1b[200~/effort\x1b[201~', '\r', '\x1b[D'])
    manager.shutdown()
  })

  it.each([['2.1.279', false], ['2.1.341', true]] as const)('按 CLI %s 同时控制速度能力和命令提交', async (version, enabled) => {
    const { manager, handlers } = hookManager({ version })
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
    handlers[0]!({ name: 'SessionStart', sessionId, model: 'claude-opus-5-5' })
    const { revision, fastModeCommand, fastMode } = await manager.chatRead({ termId, sessionId })
    expect(fastModeCommand).toBe(enabled)
    expect(fastMode).toBeUndefined()
    const params = { termId, sessionId, sendId: 'speed', revision }
    const paste = () => manager.chatInput({ ...params, action: 'command', text: '/fast on' })
    if (enabled) {
      manager.chatInput({ ...params, ...paste(), action: 'submit' })
      expect(ptys[0]!.written).toEqual(['\x1b[200~/fast on\x1b[201~', '\r'])
    } else {
      expect(paste).toThrow()
      expect(ptys[0]!.written).toEqual([])
    }
    manager.shutdown()
  })

  it('CLI 命令校验与正文隔离，本地命令无需等 UserPromptSubmit 就能继续聊天', async () => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
    handlers[0]!({ name: 'SessionStart', sessionId, model: 'Gateway/Model-V2' })
    handlers[0]!({ name: 'SessionStart', sessionId, agentId: 'child', model: 'child' })
    const { revision, model, modelIds, effortPicker, effortCommand } = await manager.chatRead({ termId, sessionId })
    expect(model).toBe('Gateway/Model-V2')
    expect(modelIds).toBe(true)
    expect(effortPicker).toBe(true)
    expect(effortCommand).toBe(true)
    const command = { termId, sessionId, sendId: 'a', revision, action: 'command', text: '/model' } as const
    for (const text of ['/effort auto', '/effort high /login', '/login', '/logout', '/model a /login', '/model --help', '/model a;whoami', '/model a\n/login', '/model\n/login', '/model\r', '!whoami', '/compact x\x1b']) {
      expect(() => manager.chatInput({ ...command, text })).toThrow()
    }
    const ack = manager.chatInput({ ...command, text: '/model Gateway/Model-V2[1m]' })
    expect(() => manager.chatInput({ ...command, ...ack, action: 'paste', text: 'hello' })).toThrow()
    const submitted = manager.chatInput({ ...command, ...ack, action: 'submit' })
    manager.chatInput({ ...command, ...submitted, sendId: 'b', action: 'paste', text: 'hello' })
    expect(ptys[0]!.written).toEqual(['\x1b[200~/model Gateway/Model-V2[1m]\x1b[201~', '\r', '\x1b[200~hello\x1b[201~'])
    manager.shutdown()
  })

  it.each([['2.1.303', undefined], ['2.1.304', true]] as const)('按 CLI %s 声明只读档位查询能力', async (version, enabled) => {
    const { manager, handlers } = hookManager({ version })
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
    handlers[0]!({ name: 'SessionStart', sessionId })
    expect((await manager.chatRead({ termId, sessionId })).effortStatus).toBe(enabled)
    manager.shutdown()
  })

  it.each(['2.1.274', '2.1.341'])('CLI %s 引导只允许在原主轮提交普通文本，插入只发 Esc', async (version) => {
    const { manager, handlers } = hookManager({ version })
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
    const read = () => manager.chatRead({ termId, sessionId })
    const emit = (name: ClaudeHookEvent['name']) => handlers[0]!({ name, sessionId })
    emit('SessionStart')
    emit('UserPromptSubmit')
    const page = await read()
    const input = { termId, sessionId, sendId: 'steering', revision: page.revision }
    const steer = (text: string) => manager.chatInput({ ...input, action: 'steer', text })
    if (version === '2.1.274') {
      expect(page.steer).toBeUndefined()
      expect(page.insert).toBeUndefined()
      expect(() => steer('普通正文')).toThrow()
      expect(() => manager.chatInput({ ...input, action: 'insert' })).toThrow()
    } else {
      expect(page).toMatchObject({ steer: true, insert: true })
      for (const text of ['/login', '  /help', '\u200b/logout', '!pwd', '#memory', '&task', 'a\x1b[201~']) {
        expect(() => steer(text)).toThrow()
      }
      const ack = steer('普通正文')
      expect(ack.bodyDigest).toBeTruthy()
      const enter = { ...input, revision: ack.revision, action: 'submit' } as const
      expect(() => manager.chatInput({ ...enter, sendId: 'other' })).toThrow()
      expect(() => manager.chatInput({ ...enter, action: 'paste', text: 'again' })).toThrow()
      emit('PreToolUse')
      manager.chatInput(enter)
      expect(() => manager.chatInput(enter)).toThrow()
      emit('PostToolUse')
      const queued = await read()
      expect(queued.steerId).toBe(input.sendId)
      expect(queued.submitted).toBeUndefined()
      const interrupted = manager.chatInput({ ...input, revision: queued.revision, sendId: 'interrupt', action: 'insert' })
      emit('PostToolUseFailure')
      expect(await read()).toMatchObject({ insertId: 'interrupt', revision: interrupted.revision })
      expect(ptys[0]!.written).toEqual(['\x1b[200~普通正文\x1b[201~', '\r', '\x1b'])
      manager.write(termId, Buffer.from('draft'))
      expect((await read()).insertId).toBeUndefined()
    }
    manager.shutdown()
  })

  it.each(['正常', '旧版本', '接管', '待刷出', '审批', '聊天粘贴中'])('保留终端草稿只允许在最新空闲画面暂存一次：%s', async (reason) => {
    const { manager, handlers } = hookManager({ version: reason === '旧版本' ? '2.1.330' : '2.1.341' })
    const c = makeCtx(1)
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), c.ctx)
    const binding = { termId, sessionId, sendId: 'sender' }
    const pty = ptys[0]!
    handlers[0]!({ name: 'SessionStart', sessionId })
    manager.write(termId, Buffer.from('未发送'))
    pty.emitData('❯ 未发送')
    await vi.advanceTimersByTimeAsync(100)
    const page = await manager.chatRead(binding)
    expect(page.stashPrompt).toBe(reason === '旧版本' ? undefined : true)
    const screenSeq = manager.attach(termId, 0, c.ctx).lastSeq
    const stash = { ...binding, revision: page.revision, action: 'stashPrompt', screenSeq }
    expect(() => parseChatInput({ ...stash, screenSeq: undefined })).toThrow()
    expect(() => parseChatInput({ ...stash, text: '不接受正文' })).toThrow()
    if (reason === '接管') manager.write(termId, Buffer.from('修改'))
    if (reason === '待刷出') pty.emitData('新画面')
    if (reason === '审批') handlers[0]!({ name: 'PermissionRequest', sessionId })
    if (reason === '聊天粘贴中') {
      stash.revision = manager.chatInput({ ...binding, revision: page.revision, action: 'paste', text: '发送中' }).revision
    }
    if (reason === '正常') {
      const ack = manager.chatInput(parseChatInput(stash))
      expect(() => manager.chatInput(parseChatInput({ ...stash, ...ack }))).toThrow()
      expect((await manager.chatRead(binding)).writable).toBe(true)
      expect(pty.written).toEqual(['未发送', '\x13'])
    } else {
      expect(() => manager.chatInput(parseChatInput(stash))).toThrow()
      expect(pty.written).not.toContain('\x13')
    }
    manager.shutdown()
  })

  it.each(['正常', '旧版本', '接管', '贴入图片', '待刷出'])('输入框里的旧消息只允许在最新空闲画面清除一次：%s', async (reason) => {
    const { manager, handlers } = hookManager({ version: reason === '旧版本' ? '2.1.330' : '2.1.341' })
    const c = makeCtx(1)
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), c.ctx)
    const binding = { termId, sessionId, sendId: 'sender' }
    const pty = ptys[0]!
    const emit = (name: 'SessionStart' | 'UserPromptSubmit' | 'Stop') => handlers[0]!({ name, sessionId })
    emit('SessionStart')
    // 用户打过的字按草稿保留，提交后才重新允许清除。方向键和粘贴标记不算打字。
    manager.write(termId, Buffer.from('旧消息'))
    expect((await manager.chatRead(binding)).clearSentPrompt).toBeUndefined()
    emit('UserPromptSubmit')
    emit('Stop')
    manager.write(termId, Buffer.from('\x1b[D'))
    pty.emitData('❯ 旧消息')
    await vi.advanceTimersByTimeAsync(100)
    const page = await manager.chatRead(binding)
    expect(page.clearSentPrompt).toBe(reason === '旧版本' ? undefined : true)
    const screenSeq = manager.attach(termId, 0, c.ctx).lastSeq
    const clear = { ...binding, revision: page.revision, action: 'clearSentPrompt', screenSeq }
    expect(() => parseChatInput({ ...clear, screenSeq: undefined })).toThrow()
    if (reason === '接管') manager.write(termId, Buffer.from('修改'))
    if (reason === '贴入图片') {
      manager.write(termId, Buffer.from('\x16'))
      expect((await manager.chatRead(binding)).clearSentPrompt).toBeUndefined()
    }
    if (reason === '待刷出') pty.emitData('新画面')
    if (reason === '正常') {
      manager.chatInput(parseChatInput(clear))
      // 连按两次 Ctrl+C 会退出 CLI，同一请求不能再次写入。
      expect(() => manager.chatInput(parseChatInput(clear))).toThrow()
      expect((await manager.chatRead(binding)).writable).toBe(true)
      expect(pty.written.filter((data) => data === '\x03')).toHaveLength(1)
    } else {
      expect(() => manager.chatInput(parseChatInput(clear))).toThrow()
      expect(pty.written).not.toContain('\x03')
    }
    manager.shutdown()
  })

  it.each(['匹配', '接管', '待刷出的画面', '审批'])('只有原插入的当前空闲画面可清除回填：%s', async (reason) => {
    const { manager, handlers } = hookManager()
    const c = makeCtx(1)
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), c.ctx)
    const binding = { termId, sessionId, sendId: 'insert' }
    const pty = ptys[0]!
    handlers[0]!({ name: 'UserPromptSubmit', sessionId })
    pty.emitData('\x1b]0;◐ hi\x07')
    const start = await manager.chatRead(binding)
    expect(start.clearRestoredPrompt).toBe(true)
    const { revision } = manager.chatInput({ ...binding, revision: start.revision, action: 'insert' })
    pty.emitData('\x1b]0;✳ hi\x07')
    await vi.advanceTimersByTimeAsync(100)
    const screenSeq = manager.attach(termId, 0, c.ctx).lastSeq
    const clear = { ...binding, revision, action: 'clearRestoredPrompt', screenSeq }
    expect(() => parseChatInput({ ...clear, screenSeq: undefined })).toThrow()
    expect(() => manager.chatInput(parseChatInput({ ...clear, sendId: 'other' }))).toThrow()
    if (reason === '接管') manager.write(termId, Buffer.from('手写草稿'))
    if (reason === '待刷出的画面') pty.emitData('新画面')
    if (reason === '审批') handlers[0]!({ name: 'PermissionRequest', sessionId })
    if (reason === '匹配') {
      const next = manager.chatInput(parseChatInput(clear))
      expect(() => manager.chatInput(parseChatInput({ ...clear, revision: next.revision }))).toThrow()
      expect(ptys[0]!.written).toEqual(['\x1b', '\x03'])
    } else {
      expect(() => manager.chatInput(parseChatInput(clear))).toThrow()
      expect(ptys[0]!.written).not.toContain('\x03')
    }
    manager.shutdown()
  })

  it.each(['审批', '接管', '结束', '新轮'])('引导粘贴后遇到%s不能再写回车', async (reason) => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
    const emit = (name: ClaudeHookEvent['name']) => handlers[0]!({ name, sessionId })
    emit('SessionStart')
    emit('UserPromptSubmit')
    const params = { termId, sessionId, sendId: 'a' }
    const { revision } = manager.chatInput({ ...params, revision: (await manager.chatRead(params)).revision, action: 'steer', text: '引导' })
    if (reason === '审批') {
      handlers[0]!({ name: 'PermissionRequest', sessionId, agentId: 'sub' })
      emit('PostToolUse')
    } else if (reason === '接管') manager.write(termId, Buffer.from('x'))
    else emit(reason === '结束' ? 'Stop' : 'UserPromptSubmit')
    expect(() => manager.chatInput({ ...params, revision, action: 'submit' })).toThrow()
    expect(ptys[0]!.written).not.toContain('\r')
    manager.shutdown()
  })

  it('带图引导由同一发送 ID 依次粘贴图片和正文后回车，其他发送不能插队', async () => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
    const emit = (name: ClaudeHookEvent['name']) => handlers[0]!({ name, sessionId })
    emit('SessionStart')
    emit('UserPromptSubmit')
    const params = { termId, sessionId, sendId: 'a' }
    const page = await manager.chatRead(params)
    expect(page.steerImages).toBe(true)
    const image = path.resolve('shot.png')
    expect(() => manager.chatInput(parseChatInput({ ...params, revision: page.revision, action: 'steerImage', text: 'shot.txt' }))).toThrow()
    const first = manager.chatInput(parseChatInput({ ...params, revision: page.revision, action: 'steerImage', text: image }))
    expect(first.bodyDigest).toBeUndefined()
    expect(() => manager.chatInput({ ...params, sendId: 'b', revision: first.revision, action: 'steer', text: '插队' })).toThrow()
    expect(() => manager.chatInput({ ...params, revision: first.revision, action: 'paste', text: '普通粘贴' })).toThrow()
    const text = manager.chatInput({ ...params, revision: first.revision, action: 'steer', text: '看这张图' })
    expect(text.bodyDigest).toBeTruthy()
    manager.chatInput({ ...params, revision: text.revision, action: 'submit' })
    expect(ptys[0]!.written).toEqual([`\x1b[200~${image}\x1b[201~`, '\x1b[200~看这张图\x1b[201~', '\r'])
    expect((await manager.chatRead(params)).steerId).toBe('a')
    manager.shutdown()
  })

  it('引导粘贴后客户端放弃提交，归属超时释放，聊天仍能停止本轮', async () => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
    const emit = (name: ClaudeHookEvent['name']) => handlers[0]!({ name, sessionId })
    emit('SessionStart')
    emit('UserPromptSubmit')
    const params = { termId, sessionId, sendId: 'a' }
    const { revision } = manager.chatInput({ ...params, revision: (await manager.chatRead(params)).revision, action: 'steer', text: '引导' })
    const held = await manager.chatRead(params)
    expect(held.writable).toBe(false)
    expect(() => manager.chatInput({ ...params, sendId: 'stop', revision, action: 'stop' })).toThrow()
    vi.advanceTimersByTime(29_000)
    emit('PreToolUse')
    expect((await manager.chatRead(params)).writable).toBe(false)
    vi.advanceTimersByTime(1_000)
    const released = await manager.chatRead(params)
    expect(released.writable).toBe(true)
    expect(released.revision).not.toBe(revision)
    expect(released.queueTurn).toBe(held.queueTurn)
    expect(() => manager.chatInput({ ...params, revision, action: 'submit' })).toThrow()
    manager.chatInput({ ...params, sendId: 'stop', revision: released.revision, action: 'stop' })
    expect(ptys[0]!.written).toEqual(['\x1b[200~引导\x1b[201~', '\x1b'])
    manager.shutdown()
  })

  it('仅支持共享队列的客户端读取变化的快照，另一端不能用旧版本领取或跨项目写入', async () => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude', runtime: { claudeConfigDir: '/tmp/qn-no-history' } } }), makeCtx(1).ctx)
    const binding = { termId, sessionId }
    handlers[0]!({ name: 'SessionStart', sessionId })
    expect((await manager.chatRead(binding)).queue).toBeUndefined()
    const { queue } = await manager.chatRead({ ...binding, queueVersion: '0' })
    const items = [{ text: '草稿', images: [] }]
    const change = { ...binding, version: queue!.version, action: 'replace', items } as const
    expect(() => manager.chatQueue({ ...change, projectRoot: '/other' })).toThrow()
    const next = manager.chatQueue(change)
    expect((await manager.chatRead({ ...binding, queueVersion: queue!.version })).queue?.items).toEqual(items)
    expect((await manager.chatRead({ ...binding, queueVersion: next.version })).queue).toBeUndefined()
    expect(() => manager.chatQueue({ ...binding, version: queue!.version, action: 'claim' })).toThrow()
    expect(ptys[0]!.written).not.toContain('草稿')
    manager.shutdown()
  })

  it('排队只跟随同一主轮，手动输入和中断让排队标识失效，审批后同一轮恢复原标识', async () => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude', runtime: { claudeConfigDir: '/tmp/qn-no-history' } } }), makeCtx(1).ctx)
    const read = () => manager.chatRead({ termId, sessionId })
    const emit = (name: ClaudeHookEvent['name']) => handlers[0]!({ name, sessionId })
    emit('SessionStart')
    expect((await read()).queueTurn).toBeUndefined()
    emit('UserPromptSubmit')
    const first = (await read()).queueTurn
    expect(first).toBeTruthy()
    emit('PreToolUse')
    emit('PostToolUse')
    emit('Stop')
    expect((await read()).queueTurn).toBe(first)
    handlers[0]!({ name: 'Notification', sessionId, notificationType: 'idle_prompt' })
    expect((await read()).queueTurn).toBe(first)
    manager.write(termId, Buffer.from('下一轮\r'))
    emit('UserPromptSubmit')
    const second = (await read()).queueTurn
    expect(second).not.toBe(first)
    handlers[0]!({ name: 'PermissionRequest', sessionId, agentId: 'child' })
    expect((await read()).queueTurn).toBeUndefined()
    const queueBinding = { termId, sessionId, queueVersion: '0' }
    const blocked = await manager.chatRead(queueBinding)
    expect(blocked.queuePendingTurn).toBe(second)
    const queued = manager.chatQueue({ termId, sessionId, action: 'replace', version: blocked.queue!.version,
      items: [{ text: '等待审批结束', images: [] }], turn: second })
    expect(queued.turn).toBe(second)
    // 审批处理后主会话继续，恢复原标识：此前排队的内容在本轮结束后照常发送。
    emit('PostToolUse')
    emit('Stop')
    expect((await read()).queueTurn).toBe(second)
    emit('UserPromptSubmit')
    manager.write(termId, Buffer.from('draft'))
    emit('Stop')
    expect((await read()).queueTurn).toBeUndefined()
    const afterTakeover = manager.chatQueue({ termId, sessionId, action: 'replace', version: queued.version, items: queued.items, turn: second })
    expect(afterTakeover.turn).toBeUndefined()
    emit('UserPromptSubmit')
    emit('StopFailure')
    expect((await read()).queueTurn).toBeUndefined()
    manager.shutdown()
  })

  it('压缩和后台任务唤醒仍属同一主轮，排队标识不变；输入作废标识后唤醒不再恢复', async () => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude', runtime: { claudeConfigDir: '/tmp/qn-no-history' } } }), makeCtx(1).ctx)
    const read = () => manager.chatRead({ termId, sessionId })
    const emit = (name: ClaudeHookEvent['name']) => handlers[0]!({ name, sessionId })
    emit('SessionStart')
    emit('UserPromptSubmit')
    const first = (await read()).queueTurn
    expect(first).toBeTruthy()
    // 长对话中途自动压缩：同一会话同一轮继续。
    handlers[0]!({ name: 'SessionStart', source: 'compact', sessionId })
    expect((await read()).queueTurn).toBe(first)
    emit('Stop')
    expect((await read()).queueTurn).toBe(first)
    // 后台任务完成后 CLI 不经提交接着工作，结束后排队消息照常发送。
    emit('PreToolUse')
    const woke = await read()
    expect(woke.status).toEqual({ state: 'working', source: 'hook' })
    expect(woke.queueTurn).toBe(first)
    emit('Stop')
    expect((await read()).queueTurn).toBe(first)
    manager.write(termId, Buffer.from('x'))
    emit('PreToolUse')
    emit('Stop')
    expect((await read()).queueTurn).toBeUndefined()
    // 提交后、Hook 确认前发生压缩，仍能确认这次提交。
    const { revision } = await read()
    const paste = { termId, sessionId, sendId: 'after-compact', revision, action: 'paste', text: 'hello' } as const
    const ack = manager.chatInput(paste)
    manager.chatInput({ ...paste, ...ack, action: 'submit' })
    handlers[0]!({ name: 'SessionStart', source: 'compact', sessionId })
    emit('UserPromptSubmit')
    expect((await read()).submitted).toBe('after-compact')
    manager.shutdown()
  })

  it('子任务交回或后台通知触发的提交 Hook 不算新一轮，排队标识不变；用户输入后才换轮', async () => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude', runtime: { claudeConfigDir: '/tmp/qn-no-history' } } }), makeCtx(1).ctx)
    const read = () => manager.chatRead({ termId, sessionId, queueVersion: '0' })
    const emit = (name: ClaudeHookEvent['name'], extra: Partial<ClaudeHookEvent> = {}) => handlers[0]!({ name, sessionId, ...extra })
    emit('SessionStart')
    emit('UserPromptSubmit')
    const { queueTurn: turn, queue } = await read()
    expect(turn).toBeTruthy()
    manager.chatQueue({ termId, sessionId, action: 'replace', version: queue!.version, items: [{ text: '排队消息', images: [] }], turn })
    // 轮内交回子任务结果：工具返回后 CLI 注入消息并触发提交 Hook。
    emit('PostToolUse', { toolName: 'Agent' })
    emit('UserPromptSubmit')
    expect((await read()).queueTurn).toBe(turn)
    // 审批期间收回的标识同样保留。
    emit('PermissionRequest', { agentId: 'child' })
    emit('UserPromptSubmit')
    expect((await read()).queueTurn).toBe(turn)
    emit('Stop')
    expect(await read()).toMatchObject({ status: { state: 'done' }, queueTurn: turn, queue: { turn } })
    // 本轮结束后被后台通知唤醒，领取前换到运行中也不丢标识。
    emit('UserPromptSubmit')
    expect(await read()).toMatchObject({ status: { state: 'working' }, queueTurn: turn })
    emit('Stop')
    // 唤醒后未触发提交、只回复文字就再次结束。
    emit('Stop')
    expect((await read()).queueTurn).toBe(turn)
    manager.write(termId, Buffer.from('继续\r'))
    emit('UserPromptSubmit')
    const next = (await read()).queueTurn
    expect(next).toBeTruthy()
    expect(next).not.toBe(turn)
    manager.shutdown()
  })

  it.each(['完成', '未执行', '被停止'])('手动压缩%s：压缩期间不放行排队消息，只有完成后沿用原轮', async (result) => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude', runtime: { claudeConfigDir: '/tmp/qn-no-history' } } }), makeCtx(1).ctx)
    const read = () => manager.chatRead({ termId, sessionId, queueVersion: '0' })
    const emit = (name: ClaudeHookEvent['name']) => handlers[0]!({ name, sessionId })
    emit('SessionStart')
    emit('UserPromptSubmit')
    emit('Stop')
    const { queueTurn: turn, revision } = await read()
    expect(turn).toBeTruthy()
    const command = { termId, sessionId, sendId: 'compact', revision, action: 'command', text: '/compact' } as const
    const ack = manager.chatInput(command)
    manager.chatInput({ ...command, ...ack, text: undefined, action: 'submit' })
    // 标题尚未转为运行中时也不能放行下一条。
    expect(await read()).toMatchObject({ status: { state: 'done' }, queueTurn: undefined, queuePendingTurn: turn })
    ptys[0]!.emitData('\x1b]0;⠋ Compacting\x07')
    expect(await read()).toMatchObject({ status: { state: 'working' }, queueTurn: undefined, queuePendingTurn: turn })
    vi.advanceTimersByTime(9_000)
    expect((await read()).queuePendingTurn).toBe(turn)
    if (result === '被停止') manager.chatInput({ termId, sessionId, sendId: 'stop', revision: (await read()).revision, action: 'stop' })
    if (result === '完成') handlers[0]!({ name: 'SessionStart', source: 'compact', sessionId })
    ptys[0]!.emitData('\x1b]0;✳ Claude\x07')
    if (result === '未执行') {
      expect((await read()).queuePendingTurn).toBe(turn)
      vi.advanceTimersByTime(10_000)
    }
    const after = await read()
    expect(after.queueTurn).toBe(result === '完成' ? turn : undefined)
    expect(after.queuePendingTurn).toBeUndefined()
    manager.shutdown()
  })

  it.each(['完成', '未执行', '被停止'])('恢复的会话还没有主轮就手动压缩%s：压缩期间排队的消息只在完成后放行', async (result) => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude', runtime: { claudeConfigDir: '/tmp/qn-no-history' } } }), makeCtx(1).ctx)
    const read = () => manager.chatRead({ termId, sessionId, queueVersion: '0' })
    handlers[0]!({ name: 'SessionStart', source: 'resume', sessionId })
    const { queueTurn, queuePendingTurn, revision } = await read()
    expect(queueTurn ?? queuePendingTurn).toBeUndefined()
    const command = { termId, sessionId, sendId: 'compact', revision, action: 'command', text: '/compact' } as const
    const ack = manager.chatInput(command)
    manager.chatInput({ ...command, ...ack, text: undefined, action: 'submit' })
    ptys[0]!.emitData('\x1b]0;⠋ Compacting\x07')
    const compacting = await read()
    const turn = compacting.queuePendingTurn
    expect(compacting).toMatchObject({ status: { state: 'working' }, queueTurn: undefined })
    expect(turn).toBeTruthy()
    const queued = manager.chatQueue({ termId, sessionId, action: 'replace', version: compacting.queue!.version,
      items: [{ text: '压缩后继续', images: [] }], turn })
    expect(queued.turn).toBe(turn)
    if (result === '被停止') manager.chatInput({ termId, sessionId, sendId: 'stop', revision: (await read()).revision, action: 'stop' })
    if (result === '完成') {
      handlers[0]!({ name: 'SessionStart', source: 'compact', sessionId })
      // 压缩已结束、标题尚未转为空闲：标识仍可用于排队，但不放行。
      expect(await read()).toMatchObject({ status: { state: 'working' }, queueTurn: undefined, queuePendingTurn: turn })
    }
    ptys[0]!.emitData('\x1b]0;✳ Claude\x07')
    if (result === '未执行') vi.advanceTimersByTime(10_000)
    const after = await read()
    expect(after.status?.state).toBe('idle')
    expect(after.queueTurn).toBe(result === '完成' ? turn : undefined)
    expect(after.queuePendingTurn).toBeUndefined()
    manager.shutdown()
  })

  it.each(['insert', 'steer'] as const)('persists terminal %s only after matching the hook and transcript', async (mode) => {
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { manager, handlers } = hookManager({ sessionId })
    const dir = await mkdtemp(path.join(tmpdir(), 'qn-terminal-insert-'))
    try {
      manager.sendModes = new SendModeHistory(dir, vi.fn())
      const project = path.join(dir, 'projects', '-work')
      await mkdir(project, { recursive: true })
      const { termId } = await manager.open(req({ agent: { kind: 'claude' }, env: { CLAUDE_CONFIG_DIR: dir } }), makeCtx(1).ctx)
      const binding = { termId, sessionId }
      const send = { ...binding, sendId: 'replace' }
      handlers[0]!({ name: 'UserPromptSubmit', sessionId })
      ptys[0]!.emitData('\x1b]0;◐ hi\x07')
      const page = await manager.chatRead(binding)
      if (mode === 'insert') {
        manager.chatInput({ ...send, revision: page.revision, action: 'insert' })
        ptys[0]!.emitData('\x1b]0;✳ hi\x07')
        await vi.advanceTimersByTimeAsync(100)
      }
      const { revision } = await manager.chatRead(binding)
      const paste = manager.chatInput({ ...send, revision, action: mode === 'insert' ? 'paste' : 'steer', text: 'fix first' })
      await manager.submitChatInput({ ...send, revision: paste.revision, action: 'submit' })
      const entry = { type: 'user', sessionId, uuid: 'prompt-1', timestamp: new Date(clock + 5).toISOString(), message: { content: 'fix first' } }
      await writeFile(path.join(project, sessionId + '.jsonl'), JSON.stringify(entry) + '\n')
      expect((await manager.chatRead(binding)).entries[0]).not.toHaveProperty('sendMode')
      handlers[0]!({ name: 'UserPromptSubmit', sessionId })
      expect((await manager.chatRead(binding)).entries[0]).toMatchObject({ id: 'prompt-1', sendMode: mode })
      manager.sendModes = new SendModeHistory(dir, vi.fn())
      expect((await manager.chatRead(binding)).entries[0]).toMatchObject({ id: 'prompt-1', sendMode: mode })
    } finally {
      manager.shutdown()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('终端聊天只把快照绑定到已由 Hook 确认且正文匹配的用户消息', async () => {
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { manager, handlers } = hookManager({ sessionId })
    const dir = await mkdtemp(path.join(tmpdir(), 'qn-terminal-checkpoint-'))
    const bind = vi.fn(async (_id: string) => {})
    const prepare = vi.fn(async () => {
      expect(ptys[0]!.written).toEqual(['\x1b[200~hello\x1b[201~'])
      return { bind }
    })
    manager.checkpoints = { prepare }
    try {
      const project = path.join(dir, 'projects', '-work')
      await mkdir(project, { recursive: true })
      const { termId } = await manager.open(req({ agent: { kind: 'claude' }, env: { CLAUDE_CONFIG_DIR: dir } }), makeCtx(1).ctx)
      const binding = { termId, sessionId }
      handlers[0]!({ name: 'SessionStart', sessionId })
      const { revision } = await manager.chatRead(binding)
      const paste = manager.chatInput({ ...binding, revision, sendId: 'send', action: 'paste', text: 'hello' })
      await manager.submitChatInput({ ...binding, revision: paste.revision, sendId: 'send', action: 'submit' })
      expect(prepare).toHaveBeenCalledWith({ agent: 'claude', threadId: sessionId, cwd: '/work' })
      const entry = { type: 'user', sessionId, uuid: 'prompt-1', timestamp: new Date(clock + 5).toISOString(), message: { content: 'hello' } }
      await writeFile(path.join(project, sessionId + '.jsonl'), JSON.stringify(entry) + '\n')
      await manager.chatRead(binding)
      expect(bind).not.toHaveBeenCalled()
      handlers[0]!({ name: 'UserPromptSubmit', sessionId })
      await manager.chatRead(binding)
      expect(bind).toHaveBeenCalledWith('prompt-1')
    } finally {
      manager.shutdown()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('发送回执只确认对应的聊天提交，CLI 异常返回 Shell 后停止接受输入', async () => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const { termId } = await manager.open(req({ agent: { kind: 'claude', runtime: { claudeConfigDir: '/tmp/qn-no-history' } } }), makeCtx(1).ctx)
    const binding = { termId, sessionId }
    handlers[0]!({ name: 'SessionStart', sessionId })
    const { revision } = await manager.chatRead(binding)
    const first = { ...binding, sendId: 'first', revision, action: 'paste', text: 'hello' } as const
    expect(() => manager.chatInput({ ...first, action: 'image', text: '/login' })).toThrow()
    const ack = manager.chatInput(first)
    expect((await manager.chatRead(binding)).writable).toBe(false)
    const submitted = manager.chatInput({ ...first, ...ack, action: 'submit' })
    expect((await manager.chatRead(binding)).writable).toBe(false)
    expect(() => manager.chatInput({ ...first, ...submitted })).toThrow()
    handlers[0]!({ name: 'UserPromptSubmit', sessionId })
    const working = await manager.chatRead(binding)
    expect(working.writable).toBe(true)
    expect(working.submitted).toBe('first')
    manager.chatInput({ ...first, revision: working.revision, action: 'stop' })
    expect(ptys[0]!.written).toEqual(['\x1b[200~hello\x1b[201~', '\r', '\x1b'])
    ptys[0]!.emitData('\x1b]777;qn-clau')
    ptys[0]!.emitData('de-exit\x07')
    handlers[0]!({ name: 'SessionStart', sessionId })
    expect((await manager.chatRead(binding)).writable).toBe(false)
    manager.shutdown()
  })

  it('聊天绑定同一 PTY，拒绝过期输入、跨项目读取与审批回车', async () => {
    const { manager, handlers } = hookManager()
    const sessionId = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const info = await manager.open(req({ agent: { kind: 'claude', runtime: { claudeConfigDir: '/tmp/qn-no-history' } } }), makeCtx(1).ctx)
    expect(info.terminalChat).toBe(true)
    const binding = { sessionId, termId: info.termId }
    handlers[0]!({ name: 'SessionStart', sessionId })
    const read = await manager.chatRead(binding)
    expect(read.writable).toBe(true)
    await expect(manager.chatRead({ ...binding, projectRoot: '/other' })).rejects.toThrow()
    const paste = { ...binding, sendId: 'first', revision: read.revision, action: 'paste', text: 'hello\nworld' } as const
    expect(() => manager.chatInput({ ...paste, text: '/login' })).toThrow()
    expect(() => manager.chatInput({ ...paste, text: 'a\x1b[201~' })).toThrow()
    const ack = manager.chatInput(paste)
    // 响应丢失后原样重发：返回同一结果，不重复写入。换了正文或发送 ID 仍拒绝。
    const written = ptys[0]!.written.length
    expect(manager.chatInput(paste)).toEqual(ack)
    expect(ptys[0]!.written).toHaveLength(written)
    expect(() => manager.chatInput({ ...paste, text: paste.text + '改' })).toThrow()
    expect(() => manager.chatInput({ ...paste, sendId: 'second' })).toThrow()
    const enter = { ...paste, ...ack, action: 'submit' } as const
    expect(() => manager.chatInput({ ...enter, sendId: 'second' })).toThrow()
    manager.write(info.termId, Buffer.from('x'))
    expect(() => manager.chatInput(enter)).toThrow()
    handlers[0]!({ name: 'PermissionRequest', sessionId })
    const blocked = await manager.chatRead(binding)
    expect(() => manager.chatInput({ ...paste, revision: blocked.revision })).toThrow()
    expect(ptys[0]!.written).toEqual(['\x1b[200~hello\nworld\x1b[201~', 'x'])
    handlers[0]!({ name: 'SessionEnd', sessionId })
    expect((await manager.chatRead(binding)).writable).toBe(false)
    handlers[0]!({ name: 'SessionStart', sessionId: 'session-2' })
    await expect(manager.chatRead(binding)).rejects.toThrow()
    manager.shutdown()
  })

  it('.agents 技能经 --plugin-dir 交给 Claude CLI，并列入聊天技能；Codex 不受影响', async () => {
    const plugin = vi.fn(async () => ({
      dir: '/state/agents-plugin',
      skills: [{ name: 'agents:deploy', description: '发布', path: '/x/deploy/SKILL.md', scope: 'repo' as const }],
    }))
    const agentsSkills = { plugin, hasProjectSkills: async () => true } as unknown as ClaudeAgentsSkills
    const { manager, handlers } = hookManager({ agentsSkills, version: '2.1.356' })
    const { ctx } = makeCtx(1)
    const { termId } = await manager.open(req({ agent: { kind: 'claude' } }), ctx)
    expect(ptys[0]!.options.args.at(-1)?.replace(/['&]/g, '')).toContain('--settings /tmp/hooks.json --plugin-dir /state/agents-plugin --session-id session-1')
    handlers[0]!({ name: 'SessionStart', sessionId: 'session-1' })
    const read = await manager.chatRead({ termId, sessionId: 'session-1', includeSkills: true })
    expect(read.skills).toContainEqual(expect.objectContaining({ name: 'agents:deploy', scope: 'repo' }))

    await manager.open(req({ agent: { kind: 'codex' } }), ctx)
    expect(plugin).toHaveBeenCalledTimes(1)
    expect(ptys[1]!.options.args.at(-1)).not.toContain('--plugin-dir')
    manager.shutdown()
  })

  it('Claude 启动参数带 --settings，令牌进环境；Hook 事件立即发出状态，退出后注销', async () => {
    const { manager, handlers, released } = hookManager()
    const c = makeCtx(1)
    const opened = await manager.open(req({ agent: { kind: 'claude' } }), c.ctx)
    const pty = ptys[0]!
    // 引号随平台的 Shell 不同，只比较参数顺序
    expect(pty.options.args.at(-1)?.replace(/['&]/g, '').trim()).toMatch(/^\/usr\/bin\/claude --settings \/tmp\/hooks\.json --session-id session-1/)
    expect(pty.options.env.QINGCODE_HOOK_TOKEN).toBe('t0')

    handlers[0]!({ name: 'UserPromptSubmit' })
    handlers[0]!({ name: 'PreToolUse', toolName: 'AskUserQuestion' })
    expect(c.activity().map((evt) => evt.status)).toEqual([
      { state: 'working', source: 'hook' },
      { state: 'blocked', kind: 'question', source: 'hook' },
    ])
    // 标题仍是空闲标记也不影响 Hook 给出的等待状态
    pty.emitData('\x1b]0;✳ q\x07')
    handlers[0]!({ name: 'Stop' })
    expect(c.activity().at(-1)).toEqual({ termId: opened.termId, busy: false, status: { state: 'done', source: 'hook' } })
    pty.emitExit()
    expect(released).toEqual([0])
    expect(c.activity().at(-1)?.status).toEqual({ state: 'idle', source: 'output' })
  })

  it('从较早的回复分支时先分出到该回复为止的会话再续接，失败时不改为完整分支', async () => {
    const from = '79f01ea0-0ec4-416c-8692-803ff6c76c92'
    const branch = '79f01ea0-0ec4-416c-8692-803ff6c76c94'
    const forkAt = '10000000-0000-4000-8000-000000000000'
    const forkClaudeSession = vi.fn(async () => branch)
    const { manager } = hookManager({ version: '2.1.351', forkClaudeSession })
    const agent = { kind: 'claude', from, fork: true, forkAt, forkName: '排查（分支）' } as const
    const env = { CLAUDE_CONFIG_DIR: '/cfg' }
    const opened = await manager.open(req({ agent, env }), makeCtx(1).ctx)
    expect(forkClaudeSession).toHaveBeenCalledExactlyOnceWith(from, { upToMessageId: forkAt, title: '排查（分支）' }, '/cfg')
    expect(opened.agent).toEqual({ kind: 'claude', sessionId: branch, from, fork: true, forkName: '排查（分支）' })
    const command = ptys[0]!.options.args.at(-1)!.replace(/'/g, '')
    expect(command).toContain(`--resume ${branch}`)
    for (const flag of ['--fork-session', '--session-id', '--name', from]) expect(command).not.toContain(flag)

    forkClaudeSession.mockRejectedValueOnce(new Error('not found'))
    await expect(manager.open(req({ agent, env }), makeCtx(1).ctx)).rejects.toMatchObject({ code: 'term_spawn_failed' })
    expect(ptys).toHaveLength(1)
    manager.shutdown()
  })

  it('Claude 分支启动复用 Hook 探测到的版本，向 CLI 提供新名称', async () => {
    const { manager, versions } = hookManager()
    const forkName = '启动计划（分支）'
    const opened = await manager.open(req({ agent: { kind: 'claude', from: 'old', fork: true, forkName } }), makeCtx(1).ctx)
    expect(versions).toEqual(['2.1.337'])
    expect(opened.agent).toEqual({ kind: 'claude', sessionId: 'session-1', from: 'old', fork: true, forkName })
    expect(ptys[0]!.options.args.at(-1)).toContain('--name=')
    expect(ptys[0]!.options.env.QINGCODE_TERMINAL_FORK_NAME).toBe(forkName)
    manager.shutdown()
  })

  it('完成后切换思考强度引起的短暂运行不算新一轮完成，真正的下一轮照常上报', async () => {
    const { manager, handlers } = hookManager()
    const c = makeCtx(1)
    await manager.open(req({ agent: { kind: 'claude' } }), c.ctx)
    const pty = ptys[0]!
    handlers[0]!({ name: 'UserPromptSubmit' })
    pty.emitData('\x1b]0;◐ hi\x07')
    handlers[0]!({ name: 'Stop' })
    pty.emitData('\x1b]0;✳ hi\x07')
    expect(c.activity().at(-1)?.status).toEqual({ state: 'done', source: 'hook' })
    pty.emitData('\x1b]0;◐ hi\x07')
    pty.emitData('\x1b]0;✳ hi\x07')
    expect(c.activity().at(-1)?.status).toEqual({ state: 'done', repeat: true, source: 'hook' })
    handlers[0]!({ name: 'UserPromptSubmit' })
    handlers[0]!({ name: 'Stop' })
    expect(c.activity().at(-1)?.status).toEqual({ state: 'done', source: 'hook' })
    manager.shutdown()
  })

  it('连续改尺寸引起的重绘不算 Codex 在工作', async () => {
    const manager = makeManager()
    const c = makeCtx(1)
    const { termId } = await manager.open(req({ agent: { kind: 'codex' } }), c.ctx)
    manager.write(termId, Buffer.from('hi\r'))
    clock += 10_000
    for (let step = 0; step < 40; step++) {
      manager.resize(termId, 80 + step, 24, c.ctx)
      clock += 50
      ptys[0]!.emitData('redraw')
      clock += 50
    }
    clock += 5000
    await vi.advanceTimersByTimeAsync(5000)
    expect(c.activity().map((event) => event.status?.state)).not.toContain('done')
    manager.shutdown()
  })

  it('运行中按 Esc、标题转为空闲后回到空闲', async () => {
    const { manager, handlers } = hookManager()
    const c = makeCtx(1)
    const opened = await manager.open(req({ agent: { kind: 'claude' } }), c.ctx)
    const pty = ptys[0]!
    handlers[0]!({ name: 'UserPromptSubmit' })
    pty.emitData('\x1b]0;◐ hi\x07')
    manager.write(opened.termId, Buffer.from('\x1b'))
    expect(c.activity().at(-1)?.status).toEqual({ state: 'working', source: 'hook' })
    pty.emitData('\x1b]0;✳ hi\x07')
    expect(c.activity().at(-1)?.status).toEqual({ state: 'idle', source: 'hook' })
  })

  it('/clear 后 Hook 带来新会话 id：终端改关联到新会话并随事件下发', async () => {
    const { manager, handlers } = hookManager()
    const c = makeCtx(1)
    const opened = await manager.open(req({ agent: { kind: 'claude' } }), c.ctx)
    handlers[0]!({ name: 'UserPromptSubmit', sessionId: 'session-1' })
    expect(c.activity().at(-1)?.agent).toBeUndefined()
    // SessionEnd 属于旧会话，不切换
    handlers[0]!({ name: 'SessionEnd', reason: 'clear', sessionId: 'session-1' })
    handlers[0]!({ name: 'UserPromptSubmit', sessionId: 'session-2' })
    expect(c.activity().at(-1)).toEqual({
      termId: opened.termId, busy: true, status: { state: 'working', source: 'hook' }, agent: { kind: 'claude', sessionId: 'session-2' },
    })
    expect(manager.list().terminals[0]?.agent).toEqual({ kind: 'claude', sessionId: 'session-2' })
    // 同一会话的后续事件不再带 agent；非法 id 忽略
    handlers[0]!({ name: 'Stop', sessionId: 'session-2' })
    handlers[0]!({ name: 'UserPromptSubmit', sessionId: 'bad id;rm' })
    expect(c.activity().at(-2)?.agent).toBeUndefined()
    expect(manager.list().terminals[0]?.agent?.sessionId).toBe('session-2')
  })

  it('/cd 后 Hook 上报的目录记为 agentCwd 并随事件下发；工具与子 Agent 事件不改，回到启动目录时清除', async () => {
    const { manager, handlers } = hookManager()
    const c = makeCtx(1)
    const opened = await manager.open(req({ agent: { kind: 'claude' } }), c.ctx)
    handlers[0]!({ name: 'SessionStart', source: 'startup', cwd: '/work' })
    expect(c.activity().some((evt) => evt.agentCwd)).toBe(false)
    handlers[0]!({ name: 'UserPromptSubmit', cwd: '/other/app' })
    expect(c.activity().find((evt) => evt.agentCwd)).toEqual({
      termId: opened.termId, busy: false, status: { state: 'idle', source: 'hook' }, agentCwd: '/other/app',
    })
    expect(manager.list().terminals[0]).toMatchObject({ cwd: '/work', agentCwd: '/other/app' })
    handlers[0]!({ name: 'PreToolUse', toolName: 'Bash', cwd: '/tmp' })
    handlers[0]!({ name: 'Stop', agentId: 'sub', cwd: '/tmp' })
    expect(manager.list().terminals[0]?.agentCwd).toBe('/other/app')
    handlers[0]!({ name: 'Stop', cwd: '/work' })
    expect(c.activity().filter((evt) => evt.agentCwd).at(-1)?.agentCwd).toBe('/work')
    expect(manager.list().terminals[0]?.agentCwd).toBeUndefined()
  })

  it('按可执行文件探测到的版本领取 Hook 登记', async () => {
    const { manager, versions } = hookManager()
    await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
    expect(versions).toEqual(['2.1.337'])
  })

  it('/clear 后 SessionStart 立即带来新会话 id，不必等下一次提交；压缩不换绑', async () => {
    const { manager, handlers } = hookManager()
    const c = makeCtx(1)
    const opened = await manager.open(req({ agent: { kind: 'claude' } }), c.ctx)
    handlers[0]!({ name: 'SessionStart', source: 'compact', sessionId: 'session-1' })
    expect(manager.list().terminals[0]?.agent?.sessionId).toBe('session-1')
    handlers[0]!({ name: 'SessionEnd', reason: 'clear', sessionId: 'session-1' })
    handlers[0]!({ name: 'SessionStart', source: 'clear', sessionId: 'session-2' })
    expect(c.activity().at(-1)).toEqual({
      termId: opened.termId, busy: false, status: { state: 'idle', source: 'hook' }, agent: { kind: 'claude', sessionId: 'session-2' },
    })
    expect(manager.list().terminals[0]?.agent).toEqual({ kind: 'claude', sessionId: 'session-2' })
  })

  it.each(['Stop', 'StopFailure'] as const)('%s 后 CLI 自行刷新界面不重新计时，工作中的输出仍计时', async (name) => {
    vi.useFakeTimers()
    try {
      const { manager, handlers } = hookManager({ hibernateMs: 30 * 60_000 })
      await manager.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
      const elapse = (minutes: number): void => {
        for (let i = 0; i < minutes; i++) {
          clock += 60_000
          vi.advanceTimersByTime(60_000)
          ptys[0]!.emitData('status line')
        }
      }
      handlers[0]!({ name: 'UserPromptSubmit', sessionId: 'session-1' })
      elapse(40)
      expect(ptys[0]!.killed).toBe(false)
      handlers[0]!({ name, sessionId: 'session-1' })
      elapse(28)
      expect(ptys[0]!.killed).toBe(false)
      elapse(3)
      expect(ptys[0]!.killed).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('/clear 结束旧会话、新 id 未到前不休眠，到了之后照常休眠', async () => {
    vi.useFakeTimers()
    try {
      const { manager, handlers } = hookManager({ hibernateMs: 60_000 })
      const c = makeCtx(1)
      await manager.open(req({ agent: { kind: 'claude' } }), c.ctx)
      handlers[0]!({ name: 'SessionEnd', reason: 'clear', sessionId: 'session-1' })
      clock += 10 * 60_000
      vi.advanceTimersByTime(2 * 60_000)
      expect(ptys[0]!.killed).toBe(false)
      handlers[0]!({ name: 'UserPromptSubmit', sessionId: 'session-2' })
      handlers[0]!({ name: 'Stop', sessionId: 'session-2' })
      clock += 10 * 60_000
      vi.advanceTimersByTime(2 * 60_000)
      expect(ptys[0]!.killed).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('Codex 不登记 Hook', async () => {
    const { manager, handlers, piHandlers } = hookManager()
    await manager.open(req({ agent: { kind: 'codex' } }), makeCtx(1).ctx)
    expect(handlers).toHaveLength(0)
    expect(piHandlers).toHaveLength(0)
    expect(ptys[0]!.options.args.at(-1)).not.toContain('--settings')
  })

  it('pi 经 --extension 上报会话：/new 后改关联到新会话，退出后注销', async () => {
    const { manager, handlers, piHandlers, released } = hookManager()
    const c = makeCtx(1)
    const opened = await manager.open(req({ agent: { kind: 'pi' } }), c.ctx)
    const pty = ptys[0]!
    expect(handlers).toHaveLength(0)
    expect(pty.options.args.at(-1)?.replace(/['&]/g, '').trim()).toMatch(/^\/usr\/bin\/claude --extension \/tmp\/pi-session\.mjs --session-id session-1/)
    expect(pty.options.env.QINGCODE_HOOK_TOKEN).toBe('p0')
    // 启动时上报的是同一会话，不换绑；非法 id 忽略
    piHandlers[0]!({ sessionId: 'session-1', reason: 'startup' })
    piHandlers[0]!({ sessionId: 'bad id;rm', reason: 'new' })
    expect(c.activity().some((evt) => evt.agent)).toBe(false)
    piHandlers[0]!({ sessionId: 'session-2', reason: 'new' })
    expect(c.activity().at(-1)).toMatchObject({ termId: opened.termId, agent: { kind: 'pi', sessionId: 'session-2' } })
    expect(manager.list().terminals[0]?.agent).toEqual({ kind: 'pi', sessionId: 'session-2' })
    pty.emitExit()
    expect(released).toEqual([100])
  })

  it('Codex 会话由客户端经 term.agentSession 告知：只改运行中的 Codex 终端并下发', async () => {
    const { manager } = hookManager()
    const c = makeCtx(1)
    const codex = await manager.open(req({ agent: { kind: 'codex', from: 'old' } }), c.ctx)
    const claude = await manager.open(req({ agent: { kind: 'claude' } }), c.ctx)
    expect(manager.setCodexSession(claude.termId, 'x')).toEqual({ applied: false })
    expect(manager.setCodexSession('missing', 'x')).toEqual({ applied: false })
    expect(manager.setCodexSession(codex.termId, 'new-thread')).toEqual({ applied: true })
    expect(c.activity().at(-1)).toMatchObject({ termId: codex.termId, agent: { kind: 'codex', sessionId: 'new-thread' } })
    expect(manager.setCodexSession(codex.termId, 'new-thread')).toEqual({ applied: false })
    ptys[0]!.emitExit()
    expect(manager.setCodexSession(codex.termId, 'later')).toEqual({ applied: false })
  })

  it('pi 分支启动时会话 id 未知，由扩展上报后补上', async () => {
    const { manager, piHandlers } = hookManager()
    await manager.open(req({ agent: { kind: 'pi', from: 'old', fork: true } }), makeCtx(1).ctx)
    expect(manager.list().terminals[0]?.agent).toEqual({ kind: 'pi', from: 'old', fork: true })
    piHandlers[0]!({ sessionId: 'forked', reason: 'startup' })
    expect(manager.list().terminals[0]?.agent).toEqual({ kind: 'pi', sessionId: 'forked' })
  })
})
