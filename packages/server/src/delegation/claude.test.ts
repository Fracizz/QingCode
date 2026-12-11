import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AgentKind, DelegationTask } from '@qn/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentHost } from '../agentHost'
import type { ClaudeWorkerTerminal, TerminalManager } from '../terminal/manager'
import type { ClaudePermissionRequest } from '../terminal/claudeHookServer'
import type { ClaudeWorkerHookEvent } from '../terminal/claudeHookStatus'
import { claudeWorkerPrompt } from '../terminal/claudeWorkerInput'
import type { createWorktreeService } from '../workspace/git/worktree'
import { canTrustWorktree, DelegationRunner } from './runner'

type Launch = Parameters<TerminalManager['openClaudeWorker']>[2]
type Readiness = ReturnType<ClaudeWorkerTerminal['readiness']>
const dirs: string[] = []
const runners: DelegationRunner[] = []

afterEach(() => {
  for (const runner of runners.splice(0)) runner.shutdown()
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true })
})

function temp() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qn-test-claude-'))
  dirs.push(dir)
  return dir
}

function fixture(readiness: Readiness = 'ready', confirmTrust = true) {
  const dir = temp()
  const root = path.join(dir, 'worktree')
  mkdirSync(root)
  const host = {
    open: vi.fn(() => { throw new Error('Claude 派发不得打开对话 host') }),
    handleClientMessage: vi.fn(), detach: vi.fn(),
  } as unknown as AgentHost
  const terminals = new Map<string, ClaudeWorkerTerminal>()
  const workers = [] as ReturnType<typeof makeTerminal>[]
  const openClaudeWorker = vi.fn(async (cwd: string, _launch: unknown, worker: Launch) => {
    const id = 'term-' + (workers.length + 1)
    const term = makeTerminal(cwd, id, worker)
    workers.push(term)
    terminals.set(id, term.terminal)
    return term.terminal
  })
  function makeTerminal(cwd: string, id: string, worker: Launch) {
    const writes: Buffer[] = []
    let screen = readiness
    let state: ReturnType<ClaudeWorkerTerminal['state']> = 'idle'
    let outputRevision = 0
    let resolveExit!: () => void
    const exited = new Promise<void>((resolve) => { resolveExit = resolve })
    const exit = () => {
      terminals.delete(id)
      resolveExit()
      worker.onExit(id)
    }
    const hook = (event: ClaudeWorkerHookEvent, permission?: ClaudePermissionRequest) => {
      if (event.name === 'UserPromptSubmit') state = 'working'
      if (event.name === 'Stop') state = 'done'
      worker.onHook(id, { sessionId: worker.sessionId, ...event }, permission)
    }
    const terminal: ClaudeWorkerTerminal = {
      id, sessionId: () => worker.sessionId, currentCwd: () => cwd, mayConfirmTrust: () => confirmTrust,
      state: () => state, readiness: () => screen, inputRevision: () => 0,
      outputRevision: () => outputRevision, hasUserDraft: () => false,
      write: (data) => { writes.push(data) }, kill: vi.fn(exit), exited,
    }
    return {
      terminal, hook, exit, writes, screen: (next: Readiness) => { screen = next },
      idle: () => { state = 'idle'; outputRevision++ },
    }
  }
  const updates = vi.fn<(task: DelegationTask) => void>()
  const worktrees = {
    create: async () => ({ cwd: root, branch: 'qn/test', base: 'HEAD' }),
    verify: async () => undefined,
  } as unknown as ReturnType<typeof createWorktreeService>
  const runner = new DelegationRunner(dir, { claude: host } as Record<AgentKind, AgentHost>, updates, () => {},
    worktrees, undefined, { openClaudeWorker, claudeWorker: (id) => terminals.get(id) })
  runners.push(runner)
  return { dir, root, runner, workers, host, openClaudeWorker, updates }
}

function permission() {
  let settled: ((decision?: 'accept' | 'decline') => void) | undefined
  let waiting = true
  return {
    onSettled: (callback: typeof settled) => { settled = callback },
    reply: vi.fn((decision?: 'accept' | 'decline') => {
      if (!waiting) return false
      waiting = false
      settled?.(decision)
      return true
    }),
  }
}

async function start(f: ReturnType<typeof fixture>, prompt = '执行测试') {
  await f.runner.run({ id: 'worker', agent: 'claude', cwd: f.dir, prompt, runtime: {}, access: 'default' })
  const worker = f.workers[0]!
  expect(worker).toBeDefined()
  return worker
}

// 只伪造 PTY 一侧。HTTP 挂起测试另行通过真实回环连接。
describe('Claude 派发执行方', () => {
  it('分开写引导、正文和延时回车，只有 Hook 结算结果，终端保留并接续', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const prompt = '任务正文\n第二行'.repeat(30)
    const first = await start(f, prompt)
    const input = claudeWorkerPrompt(prompt)
    expect(first.writes).toEqual([input.guide, input.paste])
    expect(f.runner.read('worker')).toMatchObject({ status: 'starting', termId: first.terminal.id })
    expect(f.updates).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'starting', termId: first.terminal.id }))
    const storedTask = () => JSON.parse(readFileSync(path.join(f.dir, 'delegation', 'tasks.json'), 'utf8'))[0].task
    expect(storedTask()).toMatchObject({ status: 'starting', termId: first.terminal.id })
    await vi.advanceTimersByTimeAsync(input.delay - 1)
    expect(first.writes).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(first.writes[2]).toEqual(Buffer.from('\r'))
    first.hook({ name: 'UserPromptSubmit' })
    first.hook({ name: 'PreToolUse', toolName: 'Read' })
    expect(f.runner.read('worker')).toMatchObject({ status: 'running', turns: 1, activity: '运行 Read' })
    first.hook({ name: 'Stop', result: '第一轮结果' })
    const firstTask = f.runner.read('worker')
    expect(firstTask).toMatchObject({ status: 'completed', result: '第一轮结果', termId: first.terminal.id })
    expect(first.terminal.kill).not.toHaveBeenCalled()

    await f.runner.send({ id: 'worker', prompt: '同一终端续聊' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.openClaudeWorker).toHaveBeenCalledTimes(1)
    expect(first.writes.at(-1)).toEqual(Buffer.from('\r'))
    first.hook({ name: 'UserPromptSubmit' })
    first.hook({ name: 'Stop', result: '第二轮结果' })
    const beforeExit = f.runner.read('worker')
    f.updates.mockClear()
    first.exit()
    expect(f.runner.read('worker').termId).toBeUndefined()
    expect(f.updates).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'completed', result: '第二轮结果', termId: undefined,
    }))
    expect(storedTask().updatedAt).toBeGreaterThan(beforeExit.updatedAt)
    expect(storedTask()).not.toHaveProperty('termId')

    await f.runner.send({ id: 'worker', prompt: '重开继续' })
    await vi.advanceTimersByTimeAsync(1000)
    const next = f.workers[1]!
    expect(f.openClaudeWorker).toHaveBeenLastCalledWith(f.dir, expect.objectContaining({ from: firstTask.threadId }),
      expect.objectContaining({ sessionId: firstTask.threadId }))
    next.hook({ name: 'UserPromptSubmit' })
    next.hook({ name: 'StopFailure' })
    expect(f.runner.read('worker')).toMatchObject({ status: 'failed', error: 'turn_failed', turns: 3, termId: next.terminal.id })
    expect(f.host.open).not.toHaveBeenCalled()
  })

  it('在保留的原终端手动续跑，更新任务结果并由用户在终端审批', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const worker = await start(f)
    await vi.advanceTimersByTimeAsync(1000)
    worker.hook({ name: 'UserPromptSubmit' })
    worker.hook({ name: 'Stop', result: '原结果' })

    worker.hook({ name: 'UserPromptSubmit', sessionId: 'different-session' })
    expect(f.runner.read('worker')).toMatchObject({ turns: 1, result: '原结果' })
    worker.hook({ name: 'UserPromptSubmit' })
    expect(f.runner.read('worker')).toMatchObject({ status: 'running', turns: 2, result: undefined })
    const approval = permission()
    worker.hook({ name: 'PermissionRequest', approval: { kind: 'command', summary: 'Bash printf test' } }, approval)
    expect(approval.reply).toHaveBeenCalledExactlyOnceWith()
    expect(f.runner.read('worker')).toMatchObject({ status: 'waiting', pendingApproval: undefined })
    worker.hook({ name: 'PostToolUse', toolName: 'Bash' })
    worker.hook({ name: 'Stop', result: '手动续跑结果' })
    expect(f.runner.read('worker')).toMatchObject({ status: 'completed', turns: 2, result: '手动续跑结果' })
    expect(f.openClaudeWorker).toHaveBeenCalledTimes(1)
  })

  it('仅确认实际位于任务的独立工作区的信任提示', async () => {
    const f = fixture('trust')
    const ordinary = await start(f)
    await expect.poll(() => f.runner.read('worker').status).toBe('waiting')
    expect(ordinary.writes).toEqual([])
    expect(f.runner.read('worker').activity).toContain('信任')
    expect(await canTrustWorktree(f.root, f.dir)).toBe(false)
    const child = path.join(f.root, 'child')
    mkdirSync(child)
    expect(await canTrustWorktree(f.root, child)).toBe(true)
    const link = path.join(f.root, 'elsewhere')
    symlinkSync(f.dir, link, process.platform === 'win32' ? 'junction' : 'dir')
    expect(await canTrustWorktree(f.root, link)).toBe(false)
    if (process.platform !== 'win32') {
      const sibling = f.root + '\\outside'
      mkdirSync(sibling)
      expect(await canTrustWorktree(f.root, sibling)).toBe(false)
    }

    await f.runner.run({ id: 'managed', agent: 'claude', cwd: process.cwd(), prompt: '任务正文', runtime: {}, worktree: {} })
    await expect.poll(() => f.workers[1]?.writes.length).toBe(1)
    const managed = f.workers[1]!
    expect(managed.writes).toEqual([Buffer.from('\r')])
    managed.screen('dialog')
    await expect.poll(() => f.runner.read('managed').status).toBe('waiting')
    expect(managed.writes).toHaveLength(1)
    managed.screen('needs_user')
    await expect.poll(() => f.runner.read('managed').error).toBe('needs_user')
  })

  it('用户审批单次生效，终端先答复会释放原请求，提问没有审批按钮', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const worker = await start(f)
    await vi.advanceTimersByTimeAsync(1000)
    worker.hook({ name: 'UserPromptSubmit' })
    const bash = permission()
    worker.hook({
      name: 'PermissionRequest', toolName: 'Bash', toolUseId: 'tool-1', approval: { kind: 'command', summary: 'Bash printf test' },
    }, bash)
    const task = f.runner.read('worker')
    expect(task).toMatchObject({ status: 'waiting', pendingApproval: { kind: 'command', summary: 'Bash printf test' } })
    const requestId = task.pendingApproval!.requestId
    expect(f.runner.approve({ id: 'worker', requestId, decision: 'accept' }).status).toBe('running')
    expect(bash.reply).toHaveBeenCalledWith('accept')
    expect(() => f.runner.approve({ id: 'worker', requestId, decision: 'decline' })).toThrow('该审批已被处理')
    const write = permission()
    worker.hook({
      name: 'PermissionRequest', toolName: 'Write', toolUseId: 'tool-2', approval: { kind: 'patch', summary: 'Write /tmp/test' },
    }, write)
    worker.hook({ name: 'PostToolUse', toolName: 'Write', toolUseId: 'tool-2' })
    expect(write.reply).toHaveBeenCalledWith()
    expect(f.runner.read('worker')).toMatchObject({ status: 'running', pendingApproval: undefined })
    worker.hook({ name: 'PreToolUse', toolName: 'AskUserQuestion' })
    expect(f.runner.read('worker')).toMatchObject({ status: 'waiting', pendingApproval: undefined })
    worker.hook({ name: 'PostToolUse', toolName: 'AskUserQuestion' })
    worker.hook({ name: 'Elicitation' })
    expect(f.runner.read('worker')).toMatchObject({ status: 'waiting', pendingApproval: undefined })
    worker.hook({ name: 'ElicitationResult' })
    expect(f.runner.read('worker').status).toBe('running')
  })

  it('停止先写 Esc，空闲即结算，15 秒后强制结束未退出的进程', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const worker = await start(f)
    await vi.advanceTimersByTimeAsync(1000)
    worker.hook({ name: 'UserPromptSubmit' })
    f.runner.stop('worker')
    expect(worker.writes.at(-1)).toEqual(Buffer.from('\x1b'))
    worker.idle()
    await vi.advanceTimersByTimeAsync(100)
    expect(f.runner.read('worker').status).toBe('interrupted')
    expect(worker.terminal.kill).not.toHaveBeenCalled()
    await f.runner.send({ id: 'worker', prompt: '再执行' })
    await vi.advanceTimersByTimeAsync(1000)
    worker.hook({ name: 'UserPromptSubmit' })
    f.runner.stop('worker')
    await vi.advanceTimersByTimeAsync(14_999)
    expect(worker.terminal.kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(worker.terminal.kill).toHaveBeenCalledOnce()
    expect(f.runner.read('worker')).toMatchObject({ status: 'interrupted', termId: undefined })
  })

  it('运行超时走同一条 Esc 及强制结束路径，daemon 重启结算未结束的任务', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const worker = await start(f)
    await vi.advanceTimersByTimeAsync(1000)
    worker.hook({ name: 'UserPromptSubmit' })
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(worker.writes.at(-1)).toEqual(Buffer.from('\x1b'))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(worker.terminal.kill).toHaveBeenCalledOnce()
    expect(f.runner.read('worker')).toMatchObject({ status: 'failed', error: 'timeout' })
    await f.runner.send({ id: 'worker', prompt: '重启前的任务' })
    await vi.advanceTimersByTimeAsync(1000)
    f.workers[1]!.hook({ name: 'UserPromptSubmit' })
    f.runner.shutdown()
    const restarted = new DelegationRunner(f.dir, { claude: f.host } as Record<AgentKind, AgentHost>, () => {}, () => {},
      {} as ReturnType<typeof createWorktreeService>)
    expect(restarted.read('worker')).toMatchObject({ status: 'failed', error: 'daemon_restart' })
    expect(restarted.read('worker').termId).toBeUndefined()
  })
})
