// manager 层的 Agent 终端空闲休眠。伪造 PTY 的方式沿用 manager.status.test.ts。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceContext } from '../workspace/registry'
import type { PtyBackendImpl, PtyExit, PtyProcess, PtySpawnOptions } from './backend'
import type { OpenRequest } from './logic'
import { TerminalManager } from './manager'
import { HIBERNATE_TICK_MS, isPassiveTerminalInput, normalizeHibernateMs, shouldHibernate } from './hibernate'
import type { TermActivityEvt, TermExitEvt, TermUrlEvt } from './types'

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
  killed = 0
  kill(): void {
    this.killed++
    this.exitListener?.({ code: null, signal: 'SIGTERM' })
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
    exits: () => events.filter((e) => e.name === 'term.exit').map((e) => e.payload as TermExitEvt),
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

const MIN = 60_000
const osc = (body: string) => `\x1b]7501;${body}\x1b\\`

let ptys: FakePty[]
let ids: number
let clock: number

function makeManager(hibernateMs?: number): TerminalManager {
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
    ...(hibernateMs !== undefined ? { hibernateMs } : {}),
  })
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


/** 时钟与定时器一起前进，模拟真实时间流逝。 */
async function elapse(ms: number): Promise<void> {
  clock += ms
  await vi.advanceTimersByTimeAsync(ms)
}

describe('shouldHibernate', () => {
  const base = { agent: true, hidden: false, alive: true, closing: false, state: 'idle' as const, lastActiveAt: 0 }
  it('空闲满时长才休眠，0 表示关闭', () => {
    expect(shouldHibernate(base, 30 * MIN - 1, 30 * MIN)).toBe(false)
    expect(shouldHibernate(base, 30 * MIN, 30 * MIN)).toBe(true)
    expect(shouldHibernate(base, 99 * MIN, 0)).toBe(false)
  })
  it('工作中、等待审批或问答、普通终端、隐藏或已退出的终端不休眠', () => {
    const now = 99 * MIN
    expect(shouldHibernate({ ...base, state: 'working' }, now, MIN)).toBe(false)
    expect(shouldHibernate({ ...base, state: 'blocked' }, now, MIN)).toBe(false)
    expect(shouldHibernate({ ...base, state: undefined }, now, MIN)).toBe(false)
    expect(shouldHibernate({ ...base, agent: false }, now, MIN)).toBe(false)
    expect(shouldHibernate({ ...base, hidden: true }, now, MIN)).toBe(false)
    expect(shouldHibernate({ ...base, alive: false }, now, MIN)).toBe(false)
    expect(shouldHibernate({ ...base, closing: true }, now, MIN)).toBe(false)
    expect(shouldHibernate({ ...base, state: 'done' }, now, MIN)).toBe(true)
    expect(shouldHibernate({ ...base, state: 'error' }, now, MIN)).toBe(true)
  })
  it('参数规整：负数与非数字拒绝，非零值限制在 1 分钟到 7 天', () => {
    expect(normalizeHibernateMs(-1)).toBeNull()
    expect(normalizeHibernateMs('30')).toBeNull()
    expect(normalizeHibernateMs(Number.NaN)).toBeNull()
    expect(normalizeHibernateMs(0)).toBe(0)
    expect(normalizeHibernateMs(1)).toBe(MIN)
    expect(normalizeHibernateMs(1e12)).toBe(7 * 24 * 60 * MIN)
  })
})

describe('isPassiveTerminalInput', () => {
  it.each(['\x1b[I', '\x1b[O', '\x1b[O\x1b[I', '\x1b[<35;10;5M', '\x1b[<39;10;5M', '\x1b[5;1R', '\x1b[?1;2c', '\x1b[>0;276;0c',
    '\x1b[?2026;2$y', '\x1b]11;rgb:00/00/00\x1b\\', '\x1bP>|xterm.js\x1b\\'])('界面自动发出 %j', (data) => {
    expect(isPassiveTerminalInput(data)).toBe(true)
  })
  it.each(['', 'x', '\r', '\x1b', '\x1b[A', '\x1b[3~', '\x1bOA', '\x1b[<0;10;5M', '\x1b[<32;10;5M', '\x1b[<64;10;5M',
    '\x1b[Ix', '\x1b[200~文字\x1b[201~'])('用户操作 %j', (data) => {
    expect(isPassiveTerminalInput(data)).toBe(false)
  })
})

describe('Agent 终端空闲休眠', () => {
  it('切换窗口、移动鼠标和改尺寸及其重绘不重新计时，休眠后报告工作结束', async () => {
    const m = makeManager(10 * MIN)
    const c = makeCtx(1)
    const ended = vi.fn()
    const opened = await m.open(req({ agent: { kind: 'claude' } }), c.ctx)
    m.setWorkEndedListener(ended)
    for (let i = 0; i < 3; i++) {
      await elapse(3 * MIN)
      m.write(opened.termId, Buffer.from(i === 1 ? '\x1b[<35;10;5M' : '\x1b[O\x1b[I'))
      m.resize(opened.termId, 79 + (i % 2), 24, c.ctx)
      ptys[0]!.emitData('redraw')
    }
    expect(m.activeCount).toBe(1)
    await elapse(2 * MIN)
    expect(ptys[0]!.killed).toBe(1)
    expect(m.activeCount).toBe(0)
    expect(ended).toHaveBeenCalled()
  })

  it('一轮在鼠标持续移动时结束，从结束时刻重新计时', async () => {
    const m = makeManager(5 * MIN)
    const c = makeCtx(1)
    const opened = await m.open(req({ agent: { kind: 'claude' } }), c.ctx)
    ptys[0]!.emitData(osc('state=working'))
    await elapse(20 * MIN)
    m.write(opened.termId, Buffer.from('\x1b[<35;10;5M'))
    ptys[0]!.emitData(osc('state=done'))
    await elapse(4 * MIN)
    expect(ptys[0]!.killed).toBe(0)
    await elapse(2 * MIN)
    expect(ptys[0]!.killed).toBe(1)
  })

  it('默认不休眠', async () => {
    const m = makeManager()
    await m.open(req({ agent: { kind: 'claude' } }), makeCtx(1).ctx)
    await elapse(24 * 60 * MIN)
    expect(ptys[0]!.killed).toBe(0)
  })

  it('空闲满设定时长后结束 CLI，退出原因为 hibernated，列表里不再存活', async () => {
    const m = makeManager(30 * MIN)
    const c = makeCtx(1)
    const opened = await m.open(req({ agent: { kind: 'claude' } }), c.ctx)
    await elapse(29 * MIN)
    expect(ptys[0]!.killed).toBe(0)
    await elapse(2 * MIN)
    expect(ptys[0]!.killed).toBe(1)
    expect(c.exits()).toEqual([{ termId: opened.termId, code: null, signal: 'SIGTERM', reason: 'hibernated' }])
    expect(m.list().terminals[0]).toMatchObject({ alive: false, exit: { reason: 'hibernated' }, agent: { sessionId: 'session-1' } })
  })

  it('输入与输出都会重新计时', async () => {
    const m = makeManager(10 * MIN)
    const c = makeCtx(1)
    const opened = await m.open(req({ agent: { kind: 'claude' } }), c.ctx)
    await elapse(8 * MIN)
    m.write(opened.termId, Buffer.from('x'))
    await elapse(8 * MIN)
    ptys[0]!.emitData('redraw')
    await elapse(8 * MIN)
    expect(ptys[0]!.killed).toBe(0)
    await elapse(3 * MIN)
    expect(ptys[0]!.killed).toBe(1)
  })

  it('等待审批的终端与普通终端不休眠', async () => {
    const m = makeManager(5 * MIN)
    const c = makeCtx(1)
    await m.open(req({ agent: { kind: 'claude' } }), c.ctx)
    ptys[0]!.emitData(osc('state=blocked:kind=permission'))
    await m.open(req(), c.ctx)
    await elapse(60 * MIN)
    expect(ptys.map((pty) => pty.killed)).toEqual([0, 0])
  })

  it('term.hibernate 设为 0 关闭，重新开启后对运行中的终端生效', async () => {
    const m = makeManager(5 * MIN)
    const c = makeCtx(1)
    await m.open(req({ agent: { kind: 'claude' } }), c.ctx)
    expect(m.setHibernate(0)).toEqual({ idleMs: 0 })
    await elapse(60 * MIN)
    expect(ptys[0]!.killed).toBe(0)
    m.setHibernate(5 * MIN)
    await elapse(HIBERNATE_TICK_MS)
    expect(ptys[0]!.killed).toBe(1)
  })

  it('用户主动关闭的终端不带休眠原因', async () => {
    const m = makeManager(5 * MIN)
    const c = makeCtx(1)
    const opened = await m.open(req({ agent: { kind: 'claude' } }), c.ctx)
    m.close(opened.termId)
    expect(c.exits()).toEqual([{ termId: opened.termId, code: null, signal: 'SIGTERM' }])
  })
})
