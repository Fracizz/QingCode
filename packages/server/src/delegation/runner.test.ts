import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { type AgentKind, type DelegationRunParams } from '@qn/protocol'
import type { AgentHost } from '../agentHost'
import { isScheduleClient, ScheduleRunner } from '../schedule/runner'
import { runGit } from '../workspace/git/run'
import { createWorktreeService } from '../workspace/git/worktree'
import { DelegationRunner, isDelegationClient } from './runner'

type Rpc = { id: number; method: string; params: Record<string, unknown> }
const dirs: string[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'qn-delegation-'))
  dirs.push(dir)
  const update = vi.fn()
  const scheduled = vi.fn(() => true)
  let nextTurn = 0
  let earlyApproval = false
  let manualBusy = false
  const threadDirs = new Map<unknown, unknown>()
  const createHost = (agent: AgentKind) => ({
    open: vi.fn(async () => ({ initialize: null, lastSeq: 0 })),
    detach: vi.fn(),
    handleClientMessage: vi.fn((client: number, msg: Rpc) => {
      const reply = (result: unknown) => {
        if (isScheduleClient(client)) schedule.receiveResponse(agent, { id: msg.id, result })
        else if (isDelegationClient(client)) runner.receiveResponse(client, agent, { id: msg.id, result })
      }
      if (msg.method === 'thread/start') {
        threadDirs.set('thread' + client, msg.params.cwd)
        reply({
          thread: { id: 'thread' + client }, sandbox: { type: 'readOnly' },
          approvalPolicy: 'on-request', approvalsReviewer: 'user',
        })
      } else if (msg.method === 'thread/read' || msg.method === 'thread/resume') {
        reply({ thread: { id: msg.params.threadId, cwd: threadDirs.get(msg.params.threadId) ?? dir, status: { type: manualBusy ? 'active' : 'idle' } } })
      } else if (msg.method === 'turn/start') {
        const turnId = 'turn' + ++nextTurn
        if (earlyApproval && isDelegationClient(client)) {
          emit(agent, 'item/tool/requestUserInput', { turnId, threadId: msg.params.threadId }, 'approval')
        }
        reply({ turn: { id: turnId, status: 'inProgress' } })
      } else if (msg.method === 'turn/interrupt') {
        reply({})
        emit(agent, 'turn/completed', { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: 'interrupted' } })
      } else {
        reply({})
      }
    }),
  })
  const fake = { codex: createHost('codex'), claude: createHost('claude'), pi: createHost('pi') }
  const hosts = fake as unknown as Record<AgentKind, AgentHost>
  const emit = (agent: AgentKind, method: string, params: Record<string, unknown>, id?: string) => {
    const msg = { method, params, ...(id ? { id } : {}) }
    schedule.receive(agent, msg)
    runner.receive(agent, msg)
  }
  const schedule = new ScheduleRunner(hosts)
  const warn = vi.fn()
  const worktrees = createWorktreeService(dir, () => schedule.busy)
  const runner = new DelegationRunner(dir, hosts, update, warn, worktrees)
  const launch = (id: string, extra: Partial<DelegationRunParams> = {}) =>
    runner.run({ id, agent: 'codex', cwd: dir, prompt: '请'.repeat(45) + '\n下一行', runtime: {}, ...extra })
  return {
    dir, fake, hosts, emit, schedule, scheduled, runner, update, launch, warn, worktrees,
    approval: () => { earlyApproval = true },
    manualBusy: () => { manualBusy = true },
  }
}

it.each(['codex', 'claude', 'pi'] as const)('创建 %s 持久会话，命名并保留最后一条消息', async (agent) => {
  const { runner, fake, launch, emit, update, warn } = setup()
  expect(await launch('task', { agent, model: 'model', effort: 'high' })).toMatchObject({ status: 'starting', turns: 0 })
  await vi.waitFor(() => expect(runner.read('task')).toMatchObject({ status: 'running', turns: 1 }))
  expect(update.mock.calls.filter(([task]) => task.status === 'starting')).toHaveLength(1)
  const threadId = runner.read('task').threadId
  const calls = fake[agent].handleClientMessage.mock.calls.map(([, msg]) => msg)
  expect(calls[0]).toMatchObject({ method: 'thread/start', params: { ephemeral: false } })
  expect(calls[1]).toMatchObject({ method: 'thread/name/set', params: { threadId, name: '派发：' + '请'.repeat(40) } })
  expect(calls[2]).toMatchObject({ method: 'turn/start', params: { threadId, model: 'model', effort: 'high' } })
  emit(agent, 'item/completed', { threadId, turnId: 'turn1', item: { type: 'agentMessage', text: '第一条' } })
  emit(agent, 'item/completed', { threadId, turnId: 'turn1', item: { type: 'agentMessage', text: '结'.repeat(8001) } })
  emit(agent, 'item/completed', { threadId, turnId: 'other', item: { type: 'agentMessage', text: '其他轮' } })
  emit(agent, 'turn/completed', { threadId, turn: { id: 'turn1', status: 'completed', items: [] } })
  expect(runner.list()).toMatchObject([{ threadId, status: 'completed', result: '结'.repeat(8000) }])
  expect(runner.busy).toBe(false)
  expect(warn).not.toHaveBeenCalled()
})

it('审批先于回执抵达，等待所有请求解决后恢复，随后可中断并追问', async () => {
  const { runner, fake, launch, emit, approval, update } = setup()
  approval()
  await launch('task')
  await vi.waitFor(() => expect(runner.read('task').status).toBe('waiting'))
  const threadId = runner.read('task').threadId
  emit('codex', 'item/tool/requestUserInput', { turnId: 'turn1', threadId }, 'question')
  emit('codex', 'serverRequest/resolved', { requestId: 'approval' })
  expect(runner.read('task').status).toBe('waiting')
  expect(update.mock.calls.filter(([task]) => task.status === 'waiting')).toHaveLength(1)
  emit('codex', 'serverRequest/resolved', { requestId: 'question' })
  emit('codex', 'serverRequest/resolved', { requestId: 'question' })
  expect(runner.read('task').status).toBe('running')
  expect(update.mock.calls.filter(([task]) => task.status === 'running')).toHaveLength(2)
  expect(fake.codex.handleClientMessage.mock.calls.map(([, msg]) => msg.method)).toEqual(['thread/start', 'thread/name/set', 'turn/start'])
  await expect(runner.send({ id: 'task', prompt: '再检查' })).rejects.toMatchObject({ code: 'busy' })
  expect(runner.stop('task').status).toBe('interrupted')
  expect(await runner.send({ id: 'task', prompt: '再检查' })).toMatchObject({ turns: 2, threadId, status: 'waiting' })
  runner.stop('task')
})

it('拒绝用户已经接管并正在运行的会话，保留原任务终态', async () => {
  const { runner, launch, manualBusy } = setup()
  await launch('task')
  await vi.waitFor(() => expect(runner.read('task').status).toBe('running'))
  runner.stop('task')
  manualBusy()
  await expect(runner.send({ id: 'task', prompt: '继续' })).rejects.toMatchObject({ code: 'busy' })
  expect(runner.read('task')).toMatchObject({ turns: 1, status: 'interrupted' })
})

it('最多四个派发，与定时任务同时工作，重启恢复未结束记录', async () => {
  const { runner, fake, dir, hosts, launch, schedule, scheduled, emit, warn, update, worktrees } = setup()
  schedule.start({ agent: 'codex', cwd: dir, taskId: 'schedule', prompt: '定时任务', runtime: {}, update: scheduled })
  const tasks = ['one', 'two', 'three', 'four']
  await Promise.all(tasks.map((id) => launch(id)))
  await expect(launch('five')).rejects.toMatchObject({ code: 'busy' })
  await vi.waitFor(() => expect(runner.list().filter(({ status }) => status === 'running')).toHaveLength(4))
  expect(schedule.busy).toBe(true)
  const clients = fake.codex.handleClientMessage.mock.calls.filter(([, msg]) => msg.method === 'turn/start').map(([client]) => client)
  expect(new Set(clients).size).toBe(5)
  emit('codex', 'turn/completed', { threadId: 'thread-1', turn: { id: 'turn1', status: 'completed' } })
  expect(schedule.busy).toBe(false)
  expect(runner.list().every(({ status }) => status === 'running')).toBe(true)
  runner.shutdown()
  const restarted = new DelegationRunner(dir, hosts, update, warn, worktrees)
  expect(restarted.list()).toHaveLength(4)
  expect(restarted.list().every(({ status, error }) => status === 'failed' && error === 'daemon_restart')).toBe(true)
})

it('单轮一小时超时后中断并记录原因', async () => {
  const { launch, runner } = setup()
  vi.useFakeTimers()
  await launch('task')
  await vi.waitFor(() => expect(runner.read('task').status).toBe('running'))
  await vi.advanceTimersByTimeAsync(60 * 60_000)
  expect(runner.read('task')).toMatchObject({ status: 'failed', error: 'timeout', turns: 1 })
})

async function commit(cwd: string, message: string): Promise<string> {
  await runGit(cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-m', message])
  return (await runGit(cwd, ['rev-parse', 'HEAD'])).stdout.trim()
}

async function gitProject(dir: string) {
  const repo = join(await realpath(dir), 'repo')
  const cwd = join(repo, 'sub')
  await mkdir(cwd, { recursive: true })
  await runGit(repo, ['init'])
  await writeFile(join(repo, '.gitignore'), 'local.tmp\n')
  await writeFile(join(repo, 'file.txt'), 'original\n')
  await writeFile(join(cwd, 'readme.txt'), 'subproject\n')
  await runGit(repo, ['add', '-A'])
  return { repo, cwd, base: await commit(repo, 'fixture') }
}

it('复用 T47 工作区，生成可应用的完整补丁并保护索引、文件和分支', async () => {
  const { dir, runner, worktrees, launch, emit, fake, hosts, update, warn } = setup()
  const id = randomUUID()
  const { repo, cwd, base } = await gitProject(dir)
  const prior = await worktrees.create({ id, cwd, base })
  const first = await launch(id, { cwd, worktree: { base } })
  expect(await launch(id, { cwd, worktree: { base } })).toMatchObject({ id: first.id })
  await vi.waitFor(() => expect(runner.read(id)).toMatchObject({ status: 'running', turns: 1 }), { timeout: 5000 })
  const { threadId, worktree } = runner.read(id)
  const path = prior.cwd
  expect(worktree).toEqual({ path, branch: `qn/${id}`, base })
  expect(fake.codex.handleClientMessage.mock.calls[0]?.[1]).toMatchObject({ params: { cwd: prior.projectCwd } })
  await expect(runner.diff(id)).rejects.toMatchObject({ code: 'busy' })
  await expect(runner.cleanup(id)).rejects.toMatchObject({ code: 'busy' })

  await writeFile(join(path, 'file.txt'), 'committed change\n')
  await runGit(path, ['add', 'file.txt'])
  const head = await commit(path, 'change')
  await writeFile(join(path, 'staged.txt'), 'staged version\n')
  await runGit(path, ['add', 'staged.txt'])
  await writeFile(join(path, 'staged.txt'), 'working copy version\n')
  await writeFile(join(path, 'actual.bin'), Buffer.from([0, 1, 10, 128, 255]))
  const index = (await runGit(path, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).stdout.trimEnd()
  const before = await readFile(index)
  const completion = { threadId, turn: { id: 'turn1', status: 'completed' } }
  emit('codex', 'turn/completed', completion)
  emit('codex', 'turn/completed', completion)
  await vi.waitFor(() => expect(runner.read(id)).toMatchObject({ status: 'completed', changes: 3 }), { timeout: 5000 })
  expect(update.mock.calls.filter(([task]) => task.status === 'completed')).toHaveLength(1)
  const diff = await runner.diff(id)
  expect(diff).toMatchObject({ base, head, files: 3 })
  expect(diff.patch).toContain('GIT binary patch')
  expect(diff.patch).toContain('working copy version')
  expect(diff.patch).not.toContain('staged version')
  expect(await readFile(index)).toEqual(before)
  await expect(runGit(repo, ['apply', '--3way', '--check'], { input: diff.patch })).resolves.toMatchObject({ code: 0 })
  await expect(runner.cleanup(id)).rejects.toMatchObject({ code: 'not_empty' })

  // 下一轮撤销上一轮已提交的内容，按实际基准差异计数。
  expect(await runner.send({ id, prompt: 'restore' })).toMatchObject({ status: 'running', turns: 2 })
  await writeFile(join(path, 'file.txt'), 'original\n')
  await rm(join(path, 'actual.bin'))
  emit('codex', 'turn/completed', { threadId, turn: { id: 'turn2', status: 'completed' } })
  await vi.waitFor(() => expect(runner.read(id)).toMatchObject({ status: 'completed', changes: 1 }), { timeout: 5000 })
  await runGit(path, ['add', '-A'])
  const finalHead = await commit(path, 'follow-up')
  const ignored = join(path, 'local.tmp')
  await writeFile(ignored, 'keep')
  await expect(runner.cleanup(id)).rejects.toMatchObject({ code: 'not_empty' })
  expect(await readFile(ignored, 'utf8')).toBe('keep')
  await rm(ignored)
  expect(await runner.cleanup(id)).toMatchObject({ changes: 1, worktree: { ...worktree, path: '' } })
  await expect(readFile(join(path, 'file.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await runGit(repo, ['rev-parse', `qn/${id}`])).stdout.trim()).toBe(finalHead)
  const restarted = new DelegationRunner(dir, hosts, update, warn, worktrees)
  expect(await restarted.cleanup(id)).toEqual(restarted.read(id))
  await expect(restarted.diff(id)).rejects.toMatchObject({ code: 'not_found' })
  await expect(restarted.send({ id, prompt: 'again' })).rejects.toMatchObject({ code: 'not_found' })
}, 25_000)

it('工作区补丁超过 8 MiB 时返回文件数并省略整份补丁', async () => {
  const { dir, runner, launch, emit } = setup()
  const { cwd, base } = await gitProject(dir)
  const id = randomUUID()
  await launch(id, { cwd, worktree: {} })
  await vi.waitFor(() => expect(runner.read(id).status).toBe('running'), { timeout: 5000 })
  const { threadId, worktree } = runner.read(id)
  expect(worktree).toMatchObject({ base })
  await writeFile(join(worktree!.path, 'large.txt'), 'sample line\n'.repeat(750_000))
  emit('codex', 'turn/completed', { threadId, turn: { id: 'turn1', status: 'completed' } })
  await vi.waitFor(() => expect(runner.read(id)).toMatchObject({ status: 'completed', changes: 1 }), { timeout: 5000 })
  expect(await runner.diff(id)).toEqual({ base, head: base, files: 1, patch: '', truncated: true })
}, 15_000)

it('只在请求 worktree 时要求源目录属于 Git 仓库', async () => {
  const { runner, launch } = setup()
  await expect(launch(randomUUID(), { worktree: {} })).rejects.toMatchObject({ code: 'not_git_repo' })
  expect(runner.list()).toEqual([])
  expect(await launch('shared')).toMatchObject({ status: 'starting' })
  await vi.waitFor(() => expect(runner.read('shared').status).toBe('running'))
  runner.stop('shared')
  await expect(runner.diff('shared')).rejects.toMatchObject({ code: 'not_found' })
})
