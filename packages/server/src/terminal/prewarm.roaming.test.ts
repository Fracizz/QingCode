// 跨项目 CLI 预热：纯逻辑（提示识别、切换确认）与 manager 层的领取、回退、宽限关闭。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TermPrewarmParams } from '@qn/protocol/src/workspace'
import type { WorkspaceContext } from '../workspace/registry'
import type { PtyBackendImpl, PtyExit, PtyProcess, PtySpawnOptions } from './backend'
import type { ClaudeAgentsSkills } from '../claude/agentsSkills'
import type { ClaudeHookChannel } from './claudeHookServer'
import type { ClaudeHookEvent } from './claudeHookStatus'
import type { OpenRequest, PrewarmRequest } from './logic'
import type { TermOpenResult } from './types'
import { TerminalManager } from './manager'
import {
  ROAMING_BRANCH_COMMAND,
  ROAMING_BRANCH_QUIET_MS,
  ROAMING_BRANCH_TIMEOUT_MS,
  ROAMING_CD_TIMEOUT_MS,
  ROAMING_GRACE_MS,
  ROAMING_MIN_AGE_MS,
  ROAMING_PROMPT_QUIET_MS,
  ROAMING_RESUME_TIMEOUT_MS,
  ROAMING_SUBMIT_DELAY_MS,
  ROAMING_WAIT_MS,
  ROAMING_WAIT_POLL_MS,
  WARMUP_READY_TIMEOUT_MS,
  WARMUP_SUBMIT_TIMEOUT_MS,
  hasRoamingInputPrompt,
  hasVisibleText,
  isMoveTrustPrompt,
  isTrustPrompt,
  needsUser,
  roamingTrustKey,
  roamingCdCommand,
  roamingMoveConfirmed,
  roamingResumeCommand,
  roamingResumeSpec,
  terminalPlainText,
} from './prewarm'

describe('跨项目预热的纯逻辑', () => {
  it('只有控制序列时视为界面尚未渲染', () => {
    expect(hasVisibleText(terminalPlainText('\x1b[?25l\x1b[2J\x1b[H \r\n'))).toBe(false)
    expect(hasVisibleText(terminalPlainText('\x1b[1mClaude Code\x1b[0m'))).toBe(true)
  })

  it('去掉控制序列，光标右移按空格计', () => {
    expect(terminalPlainText('\x1b[1mMoved\x1b[1Cto\x1b[0m \x1b]0;title\x07D:\\a')).toBe('Moved to D:\\a')
  })

  it('切换命令只接受不含空白、引号与控制字符的目录', () => {
    expect(roamingCdCommand('/work/repo')).toBe('/cd /work/repo')
    expect(roamingCdCommand('D:\\code\\app')).toBe('/cd D:\\code\\app')
    expect(roamingCdCommand('/work/my repo')).toBeNull()
    expect(roamingCdCommand('/work/"x"')).toBeNull()
    expect(roamingCdCommand('/work/\nx')).toBeNull()
  })

  it('确认「Moved to」后的目录与目标一致，不把更长的同前缀目录当成功', () => {
    expect(roamingMoveConfirmed('⎿  Moved to /work/repo\n❯', '/work/repo', 'linux')).toBe(true)
    expect(roamingMoveConfirmed('Moved to /work/repo2\n', '/work/repo', 'linux')).toBe(false)
    expect(roamingMoveConfirmed('/cd /work/repo', '/work/repo', 'linux')).toBe(false)
    // Windows 忽略大小写与分隔符；TUI 重绘会吞掉空格。
    expect(roamingMoveConfirmed('MovedtoD:\\Code\\App────', 'd:/code/app', 'win32')).toBe(true)
  })

  it('只有 Claude 从原会话启动可走跨项目领取，分支与续接同规格，新建不算', () => {
    expect(roamingResumeSpec({ kind: 'claude', from: 's-1' })).toBe(roamingResumeSpec({ kind: 'claude', from: 's-2' }))
    expect(roamingResumeSpec({ kind: 'claude', from: 's-1', fork: true })).toBe(roamingResumeSpec({ kind: 'claude', from: 's-1' }))
    expect(roamingResumeSpec({ kind: 'claude' })).toBeNull()
    expect(roamingResumeSpec({ kind: 'codex', from: 's-1' })).toBeNull()
    expect(roamingResumeCommand('s-1')).toBe('/resume s-1')
    expect(ROAMING_BRANCH_COMMAND).toBe('/branch')
  })

  it('识别目录信任提示与需要用户处理的登录提示', () => {
    expect(isTrustPrompt('Do you trust the files in this folder?')).toBe(true)
    expect(isTrustPrompt('Yes, I trust this folder')).toBe(true)
    expect(hasRoamingInputPrompt('Claude Code\r\nDo you trust the files in this folder?\r\n❯ 1. Yes')).toBe(false)
    expect(hasRoamingInputPrompt('Claude Code\r\n────────\r\n❯ \r\n────────')).toBe(true)
    expect(isTrustPrompt('Try "refactor <filepath>"')).toBe(false)
    expect(needsUser('Not logged in · Run /login')).toBe(true)
    expect(needsUser('❯ Try "how do I log an error?"')).toBe(false)
  })

  it('信任菜单按当前选中项决定按键，认不出时不代答；/cd 的信任询问单独识别', () => {
    expect(roamingTrustKey('Do you trust the files in this folder?\r\n❯ 1. Yes, proceed\r\n  2. No, exit')).toBe('\r')
    expect(roamingTrustKey('Is this a project you created or one you trust?\r\n❯ No, exit\r\n  Yes, I trust this folder')).toBe('\x1b[B')
    expect(roamingTrustKey('  No, exit\r\n❯ Yes, I trust this folder')).toBe('\r')
    expect(roamingTrustKey('Yes, I trust this folder')).toBeNull()
    expect(roamingTrustKey('❯ Try "fix lint errors"')).toBeNull()
    expect(isMoveTrustPrompt('Moving to a new directory: D:\\a\r\nThis session hasn\'t worked here before. Is this a directory you created or one you trust?')).toBe(true)
    expect(isMoveTrustPrompt('❯ No, stay put\r\n  Yes, move here')).toBe(true)
    expect(isMoveTrustPrompt('⎿  Moved to D:\\a')).toBe(false)
  })
})

class FakePty implements PtyProcess {
  readonly backend: 'python' | 'conpty'
  readonly supportsResize = true
  readonly pid = 4242
  written: string[] = []
  killed = 0
  private dataListener: ((chunk: Buffer) => void) | null = null
  private exitListener: ((exit: PtyExit) => void) | null = null
  /** 收到回车时的应答：模拟 CLI 对 /cd 的回显 */
  onSubmit: ((typed: string) => string | null) | null = null

  constructor(readonly options: PtySpawnOptions, windows: boolean) {
    this.backend = windows ? 'conpty' : 'python'
  }

  onData(listener: (chunk: Buffer) => void): void {
    this.dataListener = listener
  }
  onExit(listener: (exit: PtyExit) => void): void {
    this.exitListener = listener
  }
  write(data: Buffer): void {
    const text = data.toString()
    this.written.push(text)
    if (text === '\r') {
      const reply = this.onSubmit?.(this.written.slice(0, -1).join(''))
      if (reply) queueMicrotask(() => this.emitData(reply))
    }
  }
  pendingWriteBytes(): number {
    return 0
  }
  resize(): boolean {
    return true
  }
  kill(): void {
    this.killed++
    this.exitListener?.({ code: null, signal: 'SIGTERM' })
  }
  emitData(text: string): void {
    this.dataListener?.(Buffer.from(text))
  }
}

function makeCtx(): WorkspaceContext {
  return { clientId: 1, emit() {}, onClose() {}, log() {} }
}

const req = (extra: Partial<OpenRequest> = {}): OpenRequest => ({
  cwd: '/work', args: [], cols: 80, rows: 24, env: {}, backend: 'auto', agent: { kind: 'claude' }, ...extra,
})
const declare = (extra: Partial<PrewarmRequest> = {}): PrewarmRequest => ({
  cwd: '/work', shell: false, agents: [{ kind: 'claude' }], ...extra,
})

let ptys: FakePty[]
let clock: number
let ids: number
const DIR = '/home/u/.qingcode/cli-prewarm'
const MOVED_OTHER = '\r\n  ⎿  Moved to /other/repo\r\n'
const MOVED_A = '\r\n  ⎿  Moved to /a\r\n'

/** Claude Hook 通道替身：登记时记下回调，sessionStart 控制是否声称登记了 SessionStart。 */
function fakeHooks(sessionStart: boolean): { channel: ClaudeHookChannel; handlers: Array<(event: ClaudeHookEvent) => void> } {
  const handlers: Array<(event: ClaudeHookEvent) => void> = []
  return {
    handlers,
    channel: {
      async lease(onEvent) {
        handlers.push(onEvent)
        return { args: [], env: {}, ...(sessionStart ? { sessionStart: true } : {}), release() {} }
      },
      close() {},
    },
  }
}

function makeManager(
  hooks?: ClaudeHookChannel,
  ensureRoamingDir: (dir: string) => Promise<void> = async () => {},
  windows = false,
  cliVersion = '2.1.340',
  agentsSkills?: ClaudeAgentsSkills,
): TerminalManager {
  const backend: PtyBackendImpl = {
    name: windows ? 'conpty' : 'python',
    supportsResize: true,
    async spawn(options) {
      const pty = new FakePty(options, windows)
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
    agentLaunch: { platform: windows ? 'win32' : 'linux', newSessionId: () => `session-${ids}`, resolveExecutable: () => null },
    roamingDir: DIR,
    ensureRoamingDir,
    ...(hooks ? { claudeHooks: hooks, claudeVersion: async () => cliVersion } : {}),
    ...(agentsSkills ? { agentsSkills } : {}),
  })
}

async function advance(ms: number): Promise<void> {
  clock += ms
  await vi.advanceTimersByTimeAsync(ms)
  for (let index = 0; index < 8; index++) await Promise.resolve()
}

/** 让预热的 CLI 输出首屏并静止，达到可领取条件。 */
async function warmUp(pty: FakePty): Promise<void> {
  pty.emitData('\x1b[1mClaude Code\x1b[0m\r\n❯ ')
  await advance(3000)
}

beforeEach(() => {
  vi.useFakeTimers()
  ptys = []
  clock = 1000
  ids = 0
})

afterEach(() => {
  vi.useRealTimers()
})

describe('TerminalManager 定时额度预热', () => {
  const PROMPT = 'Reply with exactly: ok'
  const start = (hooks: ClaudeHookChannel | undefined, onCompleted?: () => Promise<void>) => {
    const manager = makeManager(hooks)
    const abort = new AbortController()
    const done = manager.warmupClaude({ runtime: {}, prompt: PROMPT, signal: abort.signal, onCompleted })
    return { manager, abort, done }
  }
  const submit = async (pty: FakePty) => {
    await warmUp(pty)
    await advance(ROAMING_SUBMIT_DELAY_MS)
  }

  it('在专用目录以计划模式提交一句提示词，一轮结束后读额度再关闭 CLI', async () => {
    const { channel, handlers } = fakeHooks(true)
    let killedBefore = -1
    const { manager, done } = start(channel, async () => { killedBefore = ptys[0]!.killed })
    await advance(0)
    const pty = ptys[0]!
    expect(pty.options.cwd).toBe(DIR)
    expect(pty.options.args.join(' ')).toContain('--permission-mode plan')
    expect(manager.list().terminals).toEqual([])
    expect(manager.processRoots().spare).toEqual([4242])
    await submit(pty)
    expect(pty.written).toEqual([PROMPT, '\r'])
    // 提交确认之前的结束事件不属于这一轮。
    handlers[0]!({ name: 'Stop' })
    handlers[0]!({ name: 'UserPromptSubmit' })
    await advance(1000)
    expect(pty.killed).toBe(0)
    handlers[0]!({ name: 'Stop' })
    await advance(1000)
    expect(await done).toBe('completed')
    expect(killedBefore).toBe(0)
    expect(pty.killed).toBe(1)
    // 结束后不重试、不残留。
    await advance(10 * 60_000)
    expect(ptys).toHaveLength(1)
    expect(manager.processRoots().spare).toEqual([])
  })

  it.each([['rate_limit', 'rateLimited'], ['authentication_failed', 'turnFailed']])('StopFailure %s 记为 %s', async (error, outcome) => {
    const { channel, handlers } = fakeHooks(true)
    const { done } = start(channel)
    await advance(0)
    await submit(ptys[0]!)
    handlers[0]!({ name: 'UserPromptSubmit' })
    handlers[0]!({ name: 'StopFailure', error })
    await advance(1000)
    expect(await done).toBe(outcome)
    expect(ptys[0]!.killed).toBe(1)
  })

  it('需要登录、没有 Hook、提交未确认或被停止时如实返回并关闭 CLI', async () => {
    const login = start(fakeHooks(true).channel)
    await advance(0)
    ptys[0]!.emitData('Claude Code\r\nNot logged in · Run /login\r\n❯ ')
    await advance(3000)
    expect(await login.done).toBe('needsUser')

    const bare = start(undefined)
    await advance(0)
    expect(await bare.done).toBe('unavailable')

    const silent = start(fakeHooks(true).channel)
    await advance(0)
    await submit(ptys[2]!)
    await advance(WARMUP_SUBMIT_TIMEOUT_MS + 1000)
    expect(await silent.done).toBe('unconfirmed')

    const stopped = start(fakeHooks(true).channel)
    await advance(0)
    stopped.abort.abort()
    await advance(1000)
    expect(await stopped.done).toBe('exited')

    // 停在没有输入框的界面时不发送提示词。
    const stuck = start(fakeHooks(true).channel)
    await advance(0)
    ptys[4]!.emitData('Update required')
    for (let waited = 0; waited <= WARMUP_READY_TIMEOUT_MS; waited += 1000) await advance(1000)
    expect(await stuck.done).toBe('unavailable')
    expect(ptys.map((pty) => pty.killed)).toEqual([1, 1, 1, 1, 1])
    expect(ptys.map((pty) => pty.written.length)).toEqual([0, 0, 2, 0, 0])
  })
})

describe('TerminalManager 跨项目预热', () => {
  it('冷启动后仅保留新对话入口标记，普通终端只提供聊天能力', async () => {
    const m = makeManager()
    const chat = await m.open(req({ agent: { kind: 'claude', newChat: true } }), makeCtx())
    const terminal = await m.open(req(), makeCtx())
    expect(chat.agent?.newChat).toBe(true)
    expect(terminal.terminalChat).toBe(true)
    expect(terminal.agent?.newChat).toBeUndefined()
    expect(m.list().terminals.filter((item) => item.agent?.newChat).map((item) => item.termId)).toEqual([chat.termId])
  })

  it('Windows 连接先预热，首次选项目复用同一进程，状态栏刷新不延长已确认的输入等待', async () => {
    const { channel, handlers } = fakeHooks(true)
    const m = makeManager(channel, undefined, true)
    m.prewarm({ scope: 'connection', shell: false, agents: [{ kind: 'claude' }] })
    await advance(0)
    expect(ptys.map((pty) => pty.options.cwd)).toEqual([DIR])
    const warm = ptys[0]!
    const sessionId = warm.options.args.join(' ').match(/session-\d+/)![0]
    await advance(ROAMING_MIN_AGE_MS)
    handlers[0]!({ name: 'SessionStart', source: 'startup', sessionId })
    warm.emitData('Claude Code\r\n❯ ')
    await advance(ROAMING_PROMPT_QUIET_MS)
    warm.emitData('\x1b[?25h')
    m.prewarm({ scope: 'connection', shell: false, agents: [] })
    m.prewarm(declare())
    await advance(0)
    expect(ptys).toHaveLength(1)
    warm.onSubmit = () => MOVED_A
    const opened = m.open(req({ cwd: '/a', agent: { kind: 'claude', newChat: true } }), makeCtx())
    expect(warm.written).toEqual(['/cd /a'])
    await advance(ROAMING_SUBMIT_DELAY_MS)
    expect(await opened).toMatchObject({ prewarmed: true, agent: { sessionId, newChat: true } })
    expect(m.list().terminals[0]?.agent?.newChat).toBe(true)
    handlers[0]!({ name: 'SessionStart', source: 'resume', sessionId: 'existing' })
    expect(m.list().terminals[0]?.agent).toEqual({ kind: 'claude', sessionId: 'existing' })
  })

  it.each([true, false])('目标项目带 .agents 技能（%s）时在项目里直接启动，否则照常领取', async (hasSkills) => {
    const agentsSkills = { plugin: async () => undefined, hasProjectSkills: async () => hasSkills } as unknown as ClaudeAgentsSkills
    const m = makeManager(undefined, undefined, false, undefined, agentsSkills)
    m.prewarm(declare())
    await advance(0)
    const warm = ptys[0]!
    warm.onSubmit = () => MOVED_A
    await warmUp(warm)
    const opened = m.open(req({ cwd: '/a' }), makeCtx())
    await advance(ROAMING_SUBMIT_DELAY_MS)
    const result = await opened
    expect(result.prewarmed === true).toBe(!hasSkills)
    expect(ptys.some((pty) => pty.options.cwd === '/a')).toBe(hasSkills)
    expect(warm.written).toEqual(hasSkills ? [] : ['/cd /a', '\r'])
  })

  it('按手机的模型与强度声明后，同规格的新建聊天直接领取', async () => {
    const m = makeManager()
    const agent = { kind: 'claude', model: 'claude-opus-5-5', effort: 'high' } as const
    m.prewarm(declare({ agents: [agent] }))
    await advance(0)
    const warm = ptys[0]!
    warm.onSubmit = (typed) => typed === '/cd /a' ? MOVED_A : null
    await warmUp(warm)
    const pending = m.open(req({ cwd: '/a', agent: { ...agent, newChat: true } }), makeCtx())
    await advance(300)
    expect(await pending).toMatchObject({ prewarmed: true, cwd: '/a' })
  })

  it('新建分支不等待尚未就绪的预热进程，直接按 --fork-session 启动', async () => {
    const m = makeManager(fakeHooks(true).channel)
    m.prewarm(declare())
    await advance(0)
    const opened = m.open(req({ cwd: '/a', agent: { kind: 'claude', from: 'session-9', fork: true } }), makeCtx())
    await advance(0)
    expect(ptys.map((pty) => pty.options.cwd)).toEqual([DIR, '/a'])
    expect(ptys[1]!.options.args.join(' ')).toContain('--fork-session')
    expect((await opened).prewarmed).toBeUndefined()
  })

  it('新建终端聊天不等待尚未就绪的跨项目预热进程', async () => {
    const m = makeManager(undefined, undefined, true)
    m.prewarm({ scope: 'connection', shell: false, agents: [{ kind: 'claude' }] })
    await advance(0)
    expect(ptys.map((pty) => pty.options.cwd)).toEqual([DIR])
    const result = vi.fn()
    const opened = m.open(req({ cwd: '/a', agent: { kind: 'claude', newChat: true } }), makeCtx()).then(result)
    await advance(0)
    expect(result).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/a', agent: expect.objectContaining({ newChat: true }) }))
    expect(ptys.map((pty) => pty.options.cwd)).toEqual([DIR, '/a'])
    expect(ptys[0]?.written).toEqual([])
    await opened
  })

  it('ConPTY 未收到会话确认时仍等待输出静止，不向刷新中的界面发送命令', async () => {
    const m = makeManager(undefined, undefined, true)
    m.prewarm(declare())
    await advance(0)
    const warm = ptys[0]!
    await warmUp(warm)
    warm.onSubmit = () => MOVED_A
    warm.emitData('\x1b[?25h')
    const opened = m.open(req({ cwd: '/a' }), makeCtx())
    expect(warm.written).toEqual([])
    await advance(ROAMING_PROMPT_QUIET_MS + ROAMING_WAIT_POLL_MS)
    await advance(ROAMING_SUBMIT_DELAY_MS)
    expect(await opened).toMatchObject({ prewarmed: true })
  })

  it('非 Windows 忽略连接声明，Windows 撤销连接声明不影响已准备的项目 Shell', async () => {
    const connection: TermPrewarmParams = { scope: 'connection', shell: false, agents: [{ kind: 'claude' }] }
    makeManager().prewarm(connection)
    await advance(0)
    expect(ptys).toHaveLength(0)
    const m = makeManager(undefined, undefined, true)
    m.prewarm(declare({ shell: true, agents: [] }))
    m.prewarm(connection)
    await advance(0)
    m.prewarm({ ...connection, agents: [] })
    await advance(ROAMING_GRACE_MS)
    expect(ptys.find((pty) => pty.options.cwd === DIR)?.killed).toBe(1)
    expect(ptys.find((pty) => pty.options.cwd === '/work')?.killed).toBe(0)
  })

  it('首次声明时立即打开也会等待预热，输入提示符出现后无需等满通用静止时间', async () => {
    const m = makeManager()
    m.prewarm(declare())
    const pending = m.open(req({ cwd: '/a' }), makeCtx())
    await advance(0)
    await advance(ROAMING_MIN_AGE_MS)
    expect(ptys.map((pty) => pty.options.cwd)).toEqual([DIR])
    const warm = ptys[0]!
    warm.onSubmit = () => MOVED_A
    warm.emitData('Claude Code\r\n────────\r\n❯ \r\n────────')
    await advance(ROAMING_PROMPT_QUIET_MS - 1)
    expect(warm.written).toEqual([])
    await advance(ROAMING_WAIT_POLL_MS)
    expect(warm.written).toEqual(['/cd /a'])
    await advance(ROAMING_SUBMIT_DELAY_MS)
    expect(await pending).toMatchObject({ cwd: '/a', prewarmed: true })
  })

  it('专用目录无法准备时立即回退为正常启动', async () => {
    const m = makeManager(undefined, async () => { throw new Error('directory unavailable') })
    m.prewarm(declare())
    const pending = m.open(req({ cwd: '/a' }), makeCtx())
    await advance(ROAMING_WAIT_POLL_MS)
    const opened = await pending
    expect(opened.cwd).toBe('/a')
    expect(opened.prewarmed).toBeUndefined()
    expect(ptys.map((pty) => pty.options.cwd)).toEqual(['/a'])
  })

  it('Claude 在专用目录预热，Shell 仍在项目目录；从未写入任何输入', async () => {
    const m = makeManager()
    m.prewarm(declare({ shell: true }))
    await advance(0)
    expect(ptys.map((pty) => pty.options.cwd).sort()).toEqual([DIR, '/work'].sort())
    expect(ptys.every((pty) => pty.written.length === 0)).toBe(true)
  })

  it('领取时发送 /cd 并确认目录，终端以目标目录、预置会话出现', async () => {
    const m = makeManager()
    m.prewarm(declare())
    await advance(0)
    const warm = ptys[0]!
    warm.onSubmit = (typed) => typed === '/cd /other/repo' ? '\r\n  ⎿  Moved to /other/repo\r\n' : null
    await warmUp(warm)

    const pending = m.open(req({ cwd: '/other/repo', cols: 120, rows: 40 }), makeCtx())
    await advance(300)
    const opened = await pending
    expect(warm.written).toEqual(['/cd /other/repo', '\r'])
    expect(opened).toMatchObject({ prewarmed: true, cwd: '/other/repo', cols: 120, rows: 40, agent: { kind: 'claude', sessionId: ptys[0]!.options.args.join(' ').match(/session-\d+/)![0] } })
    // 领取后在专用目录补一个新的。
    await advance(0)
    expect(ptys).toHaveLength(2)
    expect(ptys[1]!.options.cwd).toBe(DIR)
    expect(m.list().terminals).toHaveLength(1)
  })

  it('切换超时则结束该进程，在目标目录正常启动', async () => {
    const m = makeManager()
    m.prewarm(declare())
    await advance(0)
    await warmUp(ptys[0]!)
    const pending = m.open(req({ cwd: '/other' }), makeCtx())
    await advance(300 + ROAMING_CD_TIMEOUT_MS)
    const opened = await pending
    expect(ptys[0]!.killed).toBe(1)
    expect(opened.prewarmed).toBeUndefined()
    expect(opened.cwd).toBe('/other')
    expect(ptys.at(-1)!.options.cwd).toBe('/other')
  })

  it('连续打开时补位条目尚未就绪，等它就绪后领取而不是冷启动', async () => {
    const m = makeManager()
    m.prewarm(declare())
    await advance(0)
    const reply = (typed: string) => typed.startsWith('/cd ') ? `\r\n  ⎿  Moved to ${typed.slice(4)}\r\n` : null
    ptys[0]!.onSubmit = reply
    await warmUp(ptys[0]!)
    const first = m.open(req({ cwd: '/a' }), makeCtx())
    await advance(300)
    expect((await first).prewarmed).toBe(true)
    await advance(0)
    const refill = ptys[1]!
    expect(refill.options.cwd).toBe(DIR)
    refill.onSubmit = reply

    // 补位条目刚启动、尚无输出：第二次打开不另起冷启动，等它静止后领取。
    let second: TermOpenResult | undefined
    void m.open(req({ cwd: '/a' }), makeCtx()).then((opened) => { second = opened })
    await advance(ROAMING_WAIT_POLL_MS)
    expect(ptys).toHaveLength(2)
    await warmUp(refill)
    await advance(300)
    expect(second).toMatchObject({ prewarmed: true, cwd: '/a' })
    expect(refill.written).toEqual(['/cd /a', '\r'])
  })

  it('同规格并发打开时只有一个请求等待预热，其余在各自项目直接启动', async () => {
    const m = makeManager()
    m.prewarm(declare())
    const first = m.open(req({ cwd: '/a' }), makeCtx())
    const direct: TermOpenResult[] = []
    void m.open(req({ cwd: '/b' }), makeCtx()).then((term) => direct.push(term))
    void m.open(req({ cwd: '/c' }), makeCtx()).then((term) => direct.push(term))
    await advance(0)

    expect(direct.map((term) => term.cwd)).toEqual(['/b', '/c'])
    expect(direct.every((term) => term.prewarmed === undefined)).toBe(true)
    expect(ptys.map((pty) => pty.options.cwd).sort()).toEqual([DIR, '/b', '/c'].sort())
    const warm = ptys.find((pty) => pty.options.cwd === DIR)!
    warm.onSubmit = () => MOVED_A
    await warmUp(warm)
    await advance(ROAMING_SUBMIT_DELAY_MS)
    expect(await first).toMatchObject({ cwd: '/a', prewarmed: true })
  })

  it('等待补位超时则在目标目录正常启动', async () => {
    const m = makeManager()
    m.prewarm(declare())
    await advance(0)
    let opened: TermOpenResult | undefined
    void m.open(req({ cwd: '/a' }), makeCtx()).then((result) => { opened = result })
    // 一直有输出、从不静止。
    for (let waited = 0; waited < ROAMING_WAIT_MS; waited += 500) {
      ptys[0]!.emitData('loading')
      await advance(500)
    }
    await advance(ROAMING_WAIT_POLL_MS)
    expect(opened?.prewarmed).toBeUndefined()
    expect(opened?.cwd).toBe('/a')
    expect(ptys.at(-1)!.options.cwd).toBe('/a')
    expect(ptys[0]!.written).toEqual([])
  })

  it.each(['session-9', 'logical-id'])('续接 %s：领取后先 /cd 再 /resume，SessionStart 带回当前原生 id 才算成功', async (from) => {
    const { channel, handlers } = fakeHooks(true)
    const m = makeManager(channel)
    m.prewarm(declare())
    await advance(0)
    const warm = ptys[0]!
    warm.onSubmit = (typed) => {
      if (typed === '/cd /other/repo') return MOVED_OTHER
      // CLI 先结束预热会话，再以原会话发 SessionStart。
      if (typed.endsWith('/resume session-9')) queueMicrotask(() => {
        handlers[0]!({ name: 'SessionEnd', reason: 'resume', sessionId: 'session-1' })
        handlers[0]!({ name: 'SessionStart', source: 'resume', sessionId: 'session-9' })
      })
      return null
    }
    await warmUp(warm)

    const ctx = makeCtx()
    if (from === 'logical-id') ctx.claudeSessionId = (id) => id === from ? 'session-9' : id
    const pending = m.open(req({ cwd: '/other/repo', agent: { kind: 'claude', from } }), ctx)
    await advance(300)
    await advance(300)
    const opened = await pending
    expect(warm.written).toEqual(['/cd /other/repo', '\r', '/resume session-9', '\r'])
    expect(warm.written.length).toBe(4)
    expect(opened).toMatchObject({ prewarmed: true, cwd: '/other/repo', agent: { kind: 'claude', sessionId: 'session-9', from: 'session-9' } })
    expect(warm.killed).toBe(0)
  })

  it('续接时 CLI 没换到原会话：超时后结束该进程，在目标目录用 --resume 冷启动', async () => {
    const { channel } = fakeHooks(true)
    const m = makeManager(channel)
    m.prewarm(declare())
    await advance(0)
    const warm = ptys[0]!
    warm.onSubmit = (typed) => typed === '/cd /a' ? MOVED_A : null
    await warmUp(warm)
    const pending = m.open(req({ cwd: '/a', agent: { kind: 'claude', from: 'session-9' } }), makeCtx())
    await advance(300)
    await advance(300 + ROAMING_RESUME_TIMEOUT_MS)
    const opened = await pending
    expect(warm.killed).toBe(1)
    expect(opened.prewarmed).toBeUndefined()
    expect(opened.cwd).toBe('/a')
    // 引号随平台的 Shell 不同，只比较参数顺序
    expect(ptys.at(-1)!.options.args.join(' ').replace(/'/g, '')).toContain('--resume session-9')
  })

  it('没登记 SessionStart（旧版 CLI）时续接与分支都不领取', async () => {
    const { channel } = fakeHooks(false)
    const m = makeManager(channel)
    m.prewarm(declare())
    await advance(0)
    await warmUp(ptys[0]!)
    expect((await m.open(req({ cwd: '/a', agent: { kind: 'claude', from: 'session-9' } }), makeCtx())).prewarmed).toBeUndefined()
    expect((await m.open(req({ cwd: '/a', agent: { kind: 'claude', from: 'session-9', fork: true } }), makeCtx())).prewarmed).toBeUndefined()
    expect(ptys[0]!.written).toEqual([])
  })

  it('CLI 版本没有 /branch 时分支不领取，仍按 --fork-session 冷启动', async () => {
    const { channel, handlers } = fakeHooks(true)
    const m = makeManager(channel, undefined, false, '2.1.280')
    m.prewarm(declare())
    await advance(0)
    const warm = ptys[0]!
    await warmUp(warm)
    const pending = m.open(req({ cwd: '/a', agent: { kind: 'claude', from: 'session-9', fork: true } }), makeCtx())
    await advance(0)
    expect((await pending).prewarmed).toBeUndefined()
    expect(warm.written).toEqual([])
    expect(ptys.at(-1)!.options.args.join(' ').replace(/'/g, '')).toContain('--fork-session --resume session-9')

    // 同一版本的续接照常领取。
    warm.onSubmit = (typed) => {
      if (typed === '/cd /a') return MOVED_A
      if (typed.endsWith('/resume session-9')) {
        queueMicrotask(() => handlers[0]!({ name: 'SessionStart', source: 'resume', sessionId: 'session-9' }))
      }
      return null
    }
    const resumed = m.open(req({ cwd: '/a', agent: { kind: 'claude', from: 'session-9' } }), makeCtx())
    await advance(300)
    await advance(300)
    expect((await resumed).prewarmed).toBe(true)
  })

  it('分支原会话：领取后 /cd、/resume 再 /branch，SessionStart 带回新会话 id 才算成功', async () => {
    const { channel, handlers } = fakeHooks(true)
    const m = makeManager(channel)
    m.prewarm(declare())
    await advance(0)
    const warm = ptys[0]!
    warm.onSubmit = (typed) => {
      if (typed === '/cd /other/repo') return MOVED_OTHER
      if (typed.endsWith('/resume session-9')) queueMicrotask(() => {
        handlers[0]!({ name: 'SessionEnd', reason: 'resume', sessionId: 'session-1' })
        handlers[0]!({ name: 'SessionStart', source: 'resume', sessionId: 'session-9' })
      })
      // /branch 从当前会话分出新会话：先结束原会话，再以新 id 发 SessionStart。
      if (typed.endsWith(ROAMING_BRANCH_COMMAND)) queueMicrotask(() => {
        handlers[0]!({ name: 'SessionEnd', reason: 'resume', sessionId: 'session-9' })
        handlers[0]!({ name: 'SessionStart', source: 'fork', sessionId: 'session-branch' })
      })
      return null
    }
    await warmUp(warm)

    const agent = { kind: 'claude', from: 'session-9', fork: true, forkName: '登录流程（分支）' } as const
    const pending = m.open(req({ cwd: '/other/repo', agent }), makeCtx())
    await advance(300)
    await advance(300)
    await advance(ROAMING_BRANCH_QUIET_MS)
    await advance(300)
    const opened = await pending
    expect(warm.written).toEqual(['/cd /other/repo', '\r', '/resume session-9', '\r', ROAMING_BRANCH_COMMAND, '\r'])
    expect(opened).toMatchObject({
      prewarmed: true,
      cwd: '/other/repo',
      agent: { kind: 'claude', sessionId: 'session-branch', from: 'session-9', fork: true, forkName: '登录流程（分支）' },
    })
    expect(warm.killed).toBe(0)
  })

  it('分支时 CLI 没换到新会话：超时后结束该进程，在目标目录用 --fork-session 冷启动', async () => {
    const { channel, handlers } = fakeHooks(true)
    const m = makeManager(channel)
    m.prewarm(declare())
    await advance(0)
    const warm = ptys[0]!
    warm.onSubmit = (typed) => {
      if (typed === '/cd /a') return MOVED_A
      if (typed.endsWith('/resume session-9')) {
        queueMicrotask(() => handlers[0]!({ name: 'SessionStart', source: 'resume', sessionId: 'session-9' }))
      }
      return null
    }
    await warmUp(warm)
    const pending = m.open(req({ cwd: '/a', agent: { kind: 'claude', from: 'session-9', fork: true } }), makeCtx())
    await advance(300)
    await advance(300)
    await advance(ROAMING_BRANCH_QUIET_MS)
    await advance(300 + ROAMING_BRANCH_TIMEOUT_MS)
    const opened = await pending
    expect(warm.written).toEqual(['/cd /a', '\r', '/resume session-9', '\r', ROAMING_BRANCH_COMMAND, '\r'])
    expect(warm.killed).toBe(1)
    expect(opened.prewarmed).toBeUndefined()
    expect(ptys.at(-1)!.options.args.join(' ').replace(/'/g, '')).toContain('--fork-session --resume session-9')
  })

  it('目录含空格或带 from 时不领取，也不等待', async () => {
    const m = makeManager()
    m.prewarm(declare())
    await advance(0)
    await warmUp(ptys[0]!)
    expect((await m.open(req({ cwd: '/my repo' }), makeCtx())).prewarmed).toBeUndefined()
    expect((await m.open(req({ cwd: '/a', agent: { kind: 'claude', from: 'session-9' } }), makeCtx())).prewarmed).toBeUndefined()
    expect(ptys[0]!.written).toEqual([])
  })

  it('专用目录的信任提示只确认一次；登录提示不代答、不领取', async () => {
    const m = makeManager()
    m.prewarm(declare())
    await advance(0)
    ptys[0]!.emitData('Do you trust the files in this folder?\r\n❯ 1. Yes, proceed')
    await advance(300)
    ptys[0]!.emitData('Do you trust the files in this folder?')
    await advance(300)
    expect(ptys[0]!.written).toEqual(['\r'])

    ptys[0]!.emitData('Not logged in · Run /login')
    await advance(3000)
    expect((await m.open(req({ cwd: '/b' }), makeCtx())).prewarmed).toBeUndefined()
    expect(ptys[0]!.written).toEqual(['\r'])
  })

  it('专用目录信任菜单默认选中「否」时先下移到「是」再回车，不让 CLI 退出', async () => {
    const m = makeManager()
    m.prewarm(declare())
    await advance(0)
    ptys[0]!.emitData('Quick safety check: Is this a project you created or one you trust?\r\n❯ No, exit\r\n  Yes, I trust this folder')
    await advance(300)
    expect(ptys[0]!.written).toEqual(['\x1b[B'])
    ptys[0]!.emitData('  No, exit\r\n❯ Yes, I trust this folder')
    await advance(300)
    expect(ptys[0]!.written).toEqual(['\x1b[B', '\r'])
    ptys[0]!.emitData('Yes, I trust this folder')
    await advance(300)
    expect(ptys[0]!.written).toEqual(['\x1b[B', '\r'])
  })

  it('/cd 到未信任的项目时不代答，立即结束该进程并在项目里正常启动', async () => {
    const m = makeManager()
    m.prewarm(declare())
    await advance(0)
    const warm = ptys[0]!
    warm.onSubmit = (typed) => typed === '/cd /other' ? '\r\nMoving to a new directory: /other\r\nIs this a directory you created or one you trust?\r\n❯ No, stay put\r\n  Yes, move here' : null
    await warmUp(warm)
    const pending = m.open(req({ cwd: '/other' }), makeCtx())
    await advance(300)
    const opened = await pending
    expect(warm.written).toEqual(['/cd /other', '\r'])
    expect(warm.killed).toBe(1)
    expect(opened.prewarmed).toBeUndefined()
    expect(opened.cwd).toBe('/other')
  })

  it('切换项目时先撤旧声明再发新声明，已就绪的 CLI 保留；全部撤销后宽限期满才结束', async () => {
    const m = makeManager()
    m.prewarm(declare({ cwd: '/a' }))
    await advance(0)
    m.prewarm(declare({ cwd: '/a', agents: [] }))
    m.prewarm(declare({ cwd: '/b' }))
    await advance(ROAMING_GRACE_MS)
    expect(ptys).toHaveLength(1)
    expect(ptys[0]!.killed).toBe(0)

    m.prewarm(declare({ cwd: '/b', agents: [] }))
    await advance(ROAMING_GRACE_MS - 1)
    expect(ptys[0]!.killed).toBe(0)
    await advance(1)
    expect(ptys[0]!.killed).toBe(1)
  })
})
