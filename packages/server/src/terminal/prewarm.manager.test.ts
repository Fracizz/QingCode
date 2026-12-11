// 预热在 manager 层的行为：隐藏、声明、领取、补位、退避、过期与清理。
// 伪造 PTY 的方式沿用 manager.test.ts，这里不启动任何真实进程。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceError, type WorkspaceContext } from '../workspace/registry'
import type { PtyBackendImpl, PtyExit, PtyProcess, PtySpawnOptions } from './backend'
import type { OpenRequest, PrewarmRequest } from './logic'
import { TerminalManager } from './manager'
import { PREWARM_TTL_MS } from './prewarm'
import { setTerminalManagerForTest, terminalHandlers } from './index'

class FakePty implements PtyProcess {
  readonly backend = 'python' as const
  readonly supportsResize = true
  readonly pid = 4242
  written: Buffer[] = []
  resizes: Array<[number, number]> = []
  killed = 0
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
    this.written.push(data)
  }
  pendingWriteBytes(): number {
    return 0
  }
  resize(cols: number, rows: number): boolean {
    this.resizes.push([cols, rows])
    return true
  }
  kill(): void {
    this.killed++
  }
  emitData(text: string): void {
    this.dataListener?.(Buffer.from(text))
  }
  emitExit(exit: PtyExit = { code: 1, signal: null }): void {
    this.exitListener?.(exit)
  }
}

function makeCtx(clientId: number): { ctx: WorkspaceContext; events: Array<{ name: string; payload: unknown }> } {
  const events: Array<{ name: string; payload: unknown }> = []
  return {
    events,
    ctx: {
      clientId,
      emit(name, payload) {
        events.push({ name, payload })
      },
      onClose() {},
      log() {},
    },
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

const declare = (extra: Partial<PrewarmRequest> = {}): PrewarmRequest => ({
  cwd: '/work',
  shell: true,
  agents: [],
  ...extra,
})

let ptys: FakePty[]
let ids: number
let clock: number

function makeManager(extra: ConstructorParameters<typeof TerminalManager>[0] = {}): TerminalManager {
  const backend = (): PtyBackendImpl => ({
    name: 'python',
    supportsResize: true,
    async spawn(options) {
      const pty = new FakePty(options)
      ptys.push(pty)
      return pty
    },
  })
  return new TerminalManager({
    resolveBackend: async () => backend(),
    env: { SHELL: '/bin/bash', PATH: '/usr/bin' },
    randomId: () => String(++ids),
    checkCwd: async () => {},
    flushDelayMs: 5,
    now: () => clock,
    agentLaunch: { newSessionId: () => 'session-1', resolveExecutable: () => null },
    ...extra,
  })
}

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index++) await Promise.resolve()
  await vi.advanceTimersByTimeAsync(0)
}

async function advance(ms: number): Promise<void> {
  clock += ms
  await vi.advanceTimersByTimeAsync(ms)
  await settle()
}

async function codeOf(fn: () => unknown): Promise<string | undefined> {
  try {
    await fn()
  } catch (err) {
    return err instanceof WorkspaceError ? err.code : 'other'
  }
  return undefined
}

beforeEach(() => {
  vi.useFakeTimers()
  ptys = []
  ids = 0
  clock = 1000
})

afterEach(() => {
  vi.useRealTimers()
  setTerminalManagerForTest(null)
})

describe('TerminalManager 预热', () => {
  it('带派发工具的预热进程在同一连接领用前不可派发，领用后使用可见 termId', async () => {
    const m = makeManager()
    m.setDelegationTools(async (_kind, handle) => ({
      args: [], env: { QINGCODE_TERMINAL_DELEGATION: handle }, onExit: { argv: ['/node', 'release'] },
    }))
    const agent = { kind: 'claude' as const, delegationOwner: 'desktop' }
    m.prewarm(declare({ shell: false, agents: [agent] }))
    await settle()
    const handle = ptys[0]!.options.env.QINGCODE_TERMINAL_DELEGATION!
    expect(m.terminalDelegation(handle)).toBeUndefined()

    const other = await m.open(req({ agent: { ...agent, delegationOwner: 'other-desktop' } }), makeCtx(2).ctx)
    expect(other.prewarmed).toBeUndefined()
    expect(m.terminalDelegation(handle)).toBeUndefined()
    const opened = await m.open(req({ agent, termId: 'claimed' }), makeCtx(1).ctx)
    expect(opened).toMatchObject({ prewarmed: true, termId: 'claimed', delegationReady: true })
    expect(m.terminalDelegation(handle)).toMatchObject({ termId: 'claimed', owner: 'desktop', cwd: '/work', thread: 'session-1' })
    await settle()
    const nextHandle = ptys[2]!.options.env.QINGCODE_TERMINAL_DELEGATION!
    m.releaseTerminalDelegation(nextHandle)
    expect(ptys[2]!.killed).toBe(1)
    expect(m.terminalDelegation(nextHandle)).toBeUndefined()
    expect(m.terminalDelegation(handle)?.active()).toBe(true)
  })

  it('声明→就绪→领取：隐藏终端不可见、不可按 id attach/write，输出进回放缓冲', async () => {
    const m = makeManager()
    expect(m.prewarm(declare())).toEqual({ ready: 0, preparing: 1 })
    await settle()
    expect(ptys).toHaveLength(1)
    expect(m.list().terminals).toEqual([])
    expect(await codeOf(() => m.attach('pw-1', 0, makeCtx(1).ctx))).toBe('term_not_found')
    expect(await codeOf(() => m.write('pw-1', Buffer.from('x')))).toBe('term_not_found')

    ptys[0]!.emitData('welcome')
    await advance(5)
    const opened = await m.open(req({ cols: 120, rows: 40 }), makeCtx(1).ctx)
    expect(opened).toMatchObject({ created: true, prewarmed: true, cols: 120, rows: 40, startedAt: clock, alive: true })
    expect(opened.termId).not.toBe('pw-1')
    expect(ptys[0]!.resizes).toEqual([[120, 40]])
    expect(m.list().terminals).toMatchObject([{ termId: opened.termId, prewarmed: true }])
    const attached = m.attach(opened.termId, 0, makeCtx(2).ctx)
    expect(attached.chunks.map((chunk) => Buffer.from(chunk.data, 'base64').toString()).join('')).toBe('welcome')

    // 领取后异步补一个同规格的隐藏条目。
    await settle()
    expect(ptys).toHaveLength(2)
    expect(m.list().terminals).toHaveLength(1)
    expect(await codeOf(() => m.attach('pw-3', 0, makeCtx(2).ctx))).toBe('term_not_found')
  })

  it('Agent 规格一致时领取并保留预置 sessionId', async () => {
    const m = makeManager()
    m.prewarm(declare({ shell: false, agents: [{ kind: 'claude' }] }))
    await settle()
    expect(JSON.stringify(ptys[0]!.options.args)).toContain('session-1')
    // 预热只启动进程，绝不写入输入。
    expect(ptys[0]!.written).toEqual([])

    const opened = await m.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
    expect(opened.prewarmed).toBe(true)
    expect(opened.agent).toMatchObject({ kind: 'claude', sessionId: 'session-1' })
    await settle()
    expect(ptys).toHaveLength(2)
    expect(m.list().terminals).toHaveLength(1)
  })

  it('runtime 字段顺序不同仍算同一规格；cwd 按平台规整后匹配', async () => {
    const m = makeManager()
    m.prewarm(declare({
      cwd: '/work/./repo',
      shell: false,
      agents: [{ kind: 'claude', runtime: { claudePath: '/opt/claude', claudeConfigDir: '/cfg' } }],
    }))
    await settle()
    const opened = await m.open(req({
      cwd: '/work/repo',
      agent: { kind: 'claude', runtime: { claudeConfigDir: '/cfg', claudePath: '/opt/claude' } },
    }), makeCtx(1).ctx)
    expect(opened.prewarmed).toBe(true)
    expect(opened.agent?.sessionId).toBe('session-1')
    await settle()
    expect(ptys).toHaveLength(2)
  })

  it('领取过程中抛错也回退为正常 spawn，term.open 不因预热失败而失败', async () => {
    const m = makeManager()
    m.prewarm(declare())
    await settle()
    ptys[0]!.resize = () => {
      throw new Error('resize failed')
    }
    const opened = await m.open(req({ cols: 100, rows: 30 }), makeCtx(1).ctx)
    expect(opened.created).toBe(true)
    expect(opened.prewarmed).toBeUndefined()
    expect(opened.cols).toBe(100)
    expect(await codeOf(() => m.write(opened.termId, Buffer.from('x')))).toBeUndefined()
  })

  it('规格不一致、自定义 shell/args/env/backend、带 from/fork 都不领取', async () => {
    const m = makeManager()
    const ctx = makeCtx(1)
    m.prewarm(declare({ agents: [{ kind: 'claude' }] }))
    await settle()
    expect(ptys).toHaveLength(2)
    const opened = [
      await m.open(req({ agent: { kind: 'codex' } }), ctx.ctx),
      await m.open(req({ shell: '/bin/zsh' }), ctx.ctx),
      await m.open(req({ args: ['-l'] }), ctx.ctx),
      await m.open(req({ env: { FOO: 'bar' } }), ctx.ctx),
      await m.open(req({ backend: 'script' }), ctx.ctx),
      await m.open(req({ agent: { kind: 'claude', from: 'session-1' } }), ctx.ctx),
      await m.open(req({ agent: { kind: 'claude', from: 'session-1', fork: true } }), ctx.ctx),
      await m.open(req({ cwd: '/other' }), ctx.ctx),
    ]
    expect(opened.every((item) => item.prewarmed === undefined)).toBe(true)
    expect(ptys).toHaveLength(10)
    expect(m.list().terminals).toHaveLength(8)
  })

  it('条目进程已退出则丢弃并回退为正常 spawn', async () => {
    const m = makeManager()
    m.prewarm(declare())
    await settle()
    ptys[0]!.emitExit({ code: 1, signal: null })
    const opened = await m.open(req(), makeCtx(1).ctx)
    expect(opened.created).toBe(true)
    expect(opened.prewarmed).toBeUndefined()
    await settle()
    // 原隐藏条目、补位条目、正常 spawn 三条进程。
    expect(ptys).toHaveLength(3)
    expect(m.list().terminals).toHaveLength(1)
    expect(await codeOf(() => m.write(opened.termId, Buffer.from('x')))).toBeUndefined()
  })

  it('异常退出按 30s、2min、5min 退避重试，之后不再重试', async () => {
    const m = makeManager()
    m.prewarm(declare())
    await settle()
    ptys[0]!.emitExit()
    await advance(29_999)
    expect(ptys).toHaveLength(1)
    await advance(1)
    expect(ptys).toHaveLength(2)
    ptys[1]!.emitExit()
    await advance(120_000)
    expect(ptys).toHaveLength(3)
    ptys[2]!.emitExit()
    await advance(300_000)
    expect(ptys).toHaveLength(4)
    ptys[3]!.emitExit()
    // 退避用尽：条目移除，直到下次声明都不再启动。
    await advance(60_000)
    expect(ptys).toHaveLength(4)
    m.prewarm(declare())
    await settle()
    expect(ptys).toHaveLength(5)
  })

  it('清除声明结束进程，之后 term.open 走正常 spawn', async () => {
    const m = makeManager()
    m.prewarm(declare())
    await settle()
    expect(ptys[0]!.killed).toBe(0)
    expect(m.prewarm(declare({ shell: false, agents: [] }))).toEqual({ ready: 0, preparing: 0 })
    expect(ptys[0]!.killed).toBe(1)
    expect(m.list().terminals).toEqual([])
    const opened = await m.open(req(), makeCtx(1).ctx)
    expect(opened.prewarmed).toBeUndefined()
    expect(ptys).toHaveLength(2)
  })

  it('指定 termId 领取：手机网关的设备前缀 id 原样使用', async () => {
    const m = makeManager()
    const termId = 'qm-abcdef-0123456789abcdef0123456789abcdef'
    m.prewarm(declare())
    await settle()
    const opened = await m.open(req({ termId }), makeCtx(1).ctx)
    expect(opened).toMatchObject({ termId, created: true, prewarmed: true })
    expect(m.list().terminals[0]).toMatchObject({ termId, prewarmed: true })
    expect(m.attach(termId, 0, makeCtx(2).ctx).termId).toBe(termId)
    expect(await codeOf(() => m.attach('pw-1', 0, makeCtx(2).ctx))).toBe('term_not_found')
    await settle()
    expect(ptys).toHaveLength(2)
  })

  it('最多 2 个 cwd 的声明：挤出最久未声明的；10 分钟未续期全部结束', async () => {
    const m = makeManager()
    m.prewarm(declare({ cwd: '/a' }))
    await settle()
    await advance(60_000)
    m.prewarm(declare({ cwd: '/b' }))
    await settle()
    await advance(60_000)
    m.prewarm(declare({ cwd: '/c' }))
    await settle()
    expect(ptys.map((pty) => pty.killed)).toEqual([1, 0, 0])
    await advance(PREWARM_TTL_MS)
    expect(ptys.map((pty) => pty.killed)).toEqual([1, 1, 1])
    const opened = await m.open(req({ cwd: '/a' }), makeCtx(1).ctx)
    expect(opened.prewarmed).toBeUndefined()
  })

  it('续声明保留已就绪条目并重置过期计时', async () => {
    const m = makeManager()
    m.prewarm(declare())
    await settle()
    await advance(5 * 60_000)
    expect(m.prewarm(declare())).toEqual({ ready: 1, preparing: 0 })
    expect(ptys[0]!.killed).toBe(0)
    expect(ptys).toHaveLength(1)
    await advance(5 * 60_000)
    expect(ptys[0]!.killed).toBe(0)
    await advance(5 * 60_000 + 1)
    expect(ptys[0]!.killed).toBe(1)
  })

  it('shutdown 结束全部预热条目', async () => {
    const m = makeManager()
    m.prewarm(declare({ agents: [{ kind: 'claude' }] }))
    await settle()
    expect(ptys).toHaveLength(2)
    m.shutdown()
    expect(ptys.map((pty) => pty.killed)).toEqual([1, 1])
    expect(m.list().terminals).toEqual([])
  })
})

describe('term.prewarm 分发', () => {
  it('处理函数已登记，参数校验拒绝 from/fork', async () => {
    setTerminalManagerForTest(makeManager())
    const cwd = process.platform === 'win32' ? 'C:\\work' : '/work'
    const handler = terminalHandlers['term.prewarm']!
    expect(await handler({ cwd, shell: true, agents: [] }, makeCtx(1).ctx)).toEqual({ ready: 0, preparing: 1 })
    expect(await codeOf(() => handler({ cwd, shell: true, agents: [{ kind: 'claude', from: 'session-1' }] }, makeCtx(1).ctx))).toBe('params')
    expect(await codeOf(() => handler({ cwd, shell: 'yes', agents: [] }, makeCtx(1).ctx))).toBe('params')
    expect(await codeOf(() => handler({ cwd: 'rel', shell: true, agents: [] }, makeCtx(1).ctx))).toBe('params')
    await settle()
    expect(ptys).toHaveLength(1)
  })
})
