// manager 层的 Agent 状态（OSC 7501 合并）与本地地址检测。伪造 PTY 的方式沿用 manager.test.ts。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceContext } from '../workspace/registry'
import type { PtyBackendImpl, PtyExit, PtyProcess, PtySpawnOptions } from './backend'
import type { OpenRequest } from './logic'
import { TerminalManager } from './manager'
import { PROGRAM_STATUS_QUERY_REPLY } from './programStatus'
import type { TermActivityEvt, TermUrlEvt } from './types'
import type { ClaudeHookChannel } from './claudeHookServer'
import type { ClaudeHookEvent } from './claudeHookStatus'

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
  kill(): void {}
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

describe('Agent 状态', () => {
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
  function hookManager() {
    const handlers: Array<(event: ClaudeHookEvent) => void> = []
    const released: number[] = []
    const channel: ClaudeHookChannel = {
      async lease(onEvent) {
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
      agentLaunch: { newSessionId: () => 'session-1', resolveExecutable: () => null },
      claudeHooks: channel,
    })
    return { manager, handlers, released }
  }

  it('Claude 启动参数带 --settings，令牌进环境；Hook 事件立即发出状态，退出后注销', async () => {
    const { manager, handlers, released } = hookManager()
    const c = makeCtx(1)
    const opened = await manager.open(req({ agent: { kind: 'claude' } }), c.ctx)
    const pty = ptys[0]!
    // 引号随平台的 Shell 不同，只比较参数顺序
    expect(pty.options.args.at(-1)?.replace(/['&]/g, '').trim()).toMatch(/^claude --settings \/tmp\/hooks\.json --session-id session-1/)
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

  it('Codex 与 pi 不登记 Hook', async () => {
    const { manager, handlers } = hookManager()
    await manager.open(req({ agent: { kind: 'codex' } }), makeCtx(1).ctx)
    expect(handlers).toHaveLength(0)
    expect(ptys[0]!.options.args.at(-1)).not.toContain('--settings')
  })
})
