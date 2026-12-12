import { createHash, randomUUID } from 'node:crypto'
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
import { createDelegationGit } from './gitOps'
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
        emit(agent, 'turn/started', { threadId: msg.params.threadId, turn: { id: turnId, status: 'inProgress' } })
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

it.each(['codex', 'pi'] as const)('创建 %s 持久会话，命名并保留最后一条消息', async (agent) => {
  const { runner, fake, launch, emit, update, warn } = setup()
  expect(await launch('task', { agent, model: 'model', effort: 'high', serviceTier: 'fast' })).toMatchObject({ status: 'starting', turns: 0 })
  await vi.waitFor(() => expect(runner.read('task')).toMatchObject({ status: 'running', turns: 1 }))
  expect(update.mock.calls.filter(([task]) => task.status === 'starting')).toHaveLength(1)
  const threadId = runner.read('task').threadId
  const calls = fake[agent].handleClientMessage.mock.calls.map(([, msg]) => msg)
  expect(calls[0]).toMatchObject({ method: 'thread/start', params: { ephemeral: false } })
  // Codex 首轮开始后才落盘会话，名称在 turn/start 之后写入；pi 在首轮前写入。
  const [nameCall, turnCall] = agent === 'codex' ? [calls[2], calls[1]] : [calls[1], calls[2]]
  expect(nameCall).toMatchObject({ method: 'thread/name/set', params: { threadId, name: '派发：' + '请'.repeat(40) } })
  expect(turnCall).toMatchObject({ method: 'turn/start', params: { threadId, model: 'model', effort: 'high' } })
  // 服务档位只转给 Codex。
  expect((turnCall as { params: Record<string, unknown> }).params.serviceTier).toBe(agent === 'codex' ? 'fast' : undefined)
  emit(agent, 'item/completed', { threadId, turnId: 'turn1', item: { type: 'agentMessage', text: '第一条' } })
  emit(agent, 'item/completed', { threadId, turnId: 'turn1', item: { type: 'agentMessage', text: '结'.repeat(8001) } })
  emit(agent, 'item/completed', { threadId, turnId: 'other', item: { type: 'agentMessage', text: '其他轮' } })
  emit(agent, 'turn/completed', { threadId, turn: { id: 'turn1', status: 'completed', items: [] } })
  expect(runner.list()).toMatchObject([{ threadId, status: 'completed', result: '结'.repeat(8000) }])
  expect(runner.busy).toBe(false)
  expect(warn).not.toHaveBeenCalled()
})

it.each(['codex', 'pi'] as const)('派发 %s 时允许沿用执行方默认的模型、推理强度和服务档位', async (agent) => {
  const { runner, fake, launch } = setup()
  await launch('task', { agent, model: null, effort: null, serviceTier: null })
  await vi.waitFor(() => expect(runner.read('task')).toMatchObject({ status: 'running', turns: 1 }))
  const turn = fake[agent].handleClientMessage.mock.calls.find(([, msg]) => msg.method === 'turn/start')?.[1]
  expect(turn?.params).toBeDefined()
  expect(turn?.params).not.toHaveProperty('model')
  expect(turn?.params).not.toHaveProperty('effort')
  expect(turn?.params).not.toHaveProperty('serviceTier')
  runner.stop('task')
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
  expect(fake.codex.handleClientMessage.mock.calls.map(([, msg]) => msg.method)).toEqual(['thread/start', 'turn/start', 'thread/name/set'])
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

it.each(['codex', 'pi'] as const)('在 %s 原对话续跑后上报任务状态与新结果', async (agent) => {
  const { runner, launch, emit, update } = setup()
  await launch('task', { agent })
  await vi.waitFor(() => expect(runner.read('task').status).toBe('running'))
  const { threadId } = runner.stop('task')
  const turnId = 'manual-turn'
  const started = { threadId, turn: { id: turnId, status: 'inProgress' } }
  update.mockClear()
  emit(agent, 'turn/started', { ...started, threadId: 'fork' })
  emit(agent === 'codex' ? 'pi' : 'codex', 'turn/started', started)
  expect(runner.read('task')).toMatchObject({ status: 'interrupted', turns: 1 })

  emit(agent, 'turn/started', started)
  emit(agent, 'turn/started', started)
  emit(agent, 'turn/completed', { threadId, turn: { id: 'turn1', status: 'interrupted' } })
  expect(runner.read('task')).toMatchObject({ status: 'running', turns: 2 })
  await expect(runner.send({ id: 'task', prompt: '再追问' })).rejects.toMatchObject({ code: 'busy' })

  emit(agent, 'item/commandExecution/requestApproval', { threadId, turnId, command: 'make' }, 'cmd')
  expect(runner.read('task')).toMatchObject({ status: 'waiting', activity: '$ make' })
  expect(runner.read('task').pendingApproval).toBeUndefined()
  expect(() => runner.approve({ id: 'task', requestId: 'cmd', decision: 'accept' }))
    .toThrow(expect.objectContaining({ code: 'already_resolved' }))
  emit(agent, 'serverRequest/resolved', { requestId: 'cmd' })
  emit(agent, 'item/completed', { threadId, turnId, item: { type: 'agentMessage', text: '已按要求修改' } })
  emit(agent, 'turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
  expect(runner.read('task')).toMatchObject({ status: 'completed', turns: 2, result: '已按要求修改' })
  expect(update.mock.calls.map(([task]) => task.status)).toEqual(['running', 'waiting', 'running', 'running', 'completed'])
  expect(runner.busy).toBe(false)
})

it('直接续跑与主控追问同时开始时，只登记真正启动的轮次', async () => {
  const { runner, launch, emit, fake, manualBusy } = setup()
  await launch('task')
  await vi.waitFor(() => expect(runner.read('task').status).toBe('running'))
  const { threadId } = runner.stop('task')
  const turn = { id: 'manual-turn', status: 'inProgress' }
  fake.codex.open.mockImplementationOnce(async () => {
    emit('codex', 'turn/started', { threadId, turn })
    manualBusy()
    return { initialize: null, lastSeq: 0 }
  })
  await expect(runner.send({ id: 'task', prompt: '再次检查' })).rejects.toMatchObject({ code: 'busy' })
  expect(runner.read('task')).toMatchObject({ turns: 2, status: 'running' })
  emit('codex', 'turn/completed', { threadId, turn: { ...turn, status: 'completed' } })
  expect(runner.read('task')).toMatchObject({ turns: 2, status: 'completed' })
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

it('只把已审阅的改动应用到执行机的干净目标分支', async () => {
  const { dir, runner, launch, emit } = setup()
  const { repo, cwd } = await gitProject(dir)
  const { applyPatch } = createDelegationGit(dir)
  const branch = (await runGit(repo, ['branch', '--show-current'])).stdout.trim()
  const id = randomUUID()
  await launch(id, { cwd, worktree: {} })
  await vi.waitFor(() => expect(runner.read(id).status).toBe('running'))
  const { threadId, worktree } = runner.read(id)
  await writeFile(join(worktree!.path, 'file.txt'), 'reviewed\n')
  emit('codex', 'turn/completed', { threadId, turn: { id: 'turn1', status: 'completed' } })
  await vi.waitFor(() => expect(runner.read(id)).toMatchObject({ status: 'completed', changes: 1 }))
  const { patch } = await runner.diff(id)
  const params = { id, path: cwd, branch, revision: createHash('sha256').update(patch).digest('hex') }
  await expect(runner.applyAtWorker({ ...params, branch: 'other' }, applyPatch)).rejects.toMatchObject({ code: 'worker_branch' })
  await expect(runner.applyAtWorker({ ...params, revision: '0'.repeat(64) }, applyPatch)).rejects.toMatchObject({ code: 'review_changed' })
  await writeFile(join(repo, 'pending.txt'), 'unsaved\n')
  await expect(runner.applyAtWorker(params, applyPatch)).rejects.toMatchObject({ code: 'worker_dirty' })
  expect(await readFile(join(repo, 'file.txt'), 'utf8')).toBe('original\n')
  await rm(join(repo, 'pending.txt'))
  expect((await runner.diff(id)).patch).toBe(patch)
  expect(await runner.applyAtWorker(params, applyPatch)).toEqual({ files: 1, conflicts: [] })
  expect(await runner.applyAtWorker(params, applyPatch)).toEqual({ files: 1, conflicts: [] })
  await expect(runner.send({ id, prompt: '继续' })).rejects.toMatchObject({ code: 'already_applied' })
  expect((await runGit(repo, ['diff', '--cached', '--name-only'])).stdout.trim()).toBe('file.txt')
  expect(await readFile(join(repo, 'file.txt'), 'utf8')).toBe('reviewed\n')
  expect(await readFile(join(worktree!.path, 'file.txt'), 'utf8')).toBe('reviewed\n')
})

it('要求交付补丁但 worktree 无改动时，记录缺少交付物，单独保留验证结果', async () => {
  const { dir, runner, launch, emit } = setup()
  const { cwd, base } = await gitProject(dir)
  const id = randomUUID()
  await launch(id, { cwd, worktree: { base }, expectPatch: true })
  await vi.waitFor(() => expect(runner.read(id)).toMatchObject({ status: 'running' }), { timeout: 5000 })
  const { threadId } = runner.read(id)
  emit('codex', 'turn/completed', { threadId, turn: { id: 'turn1', status: 'completed', items: [
    { type: 'agentMessage', text: 'Test failed.\nQingCode verification: failed' },
  ] } })
  await vi.waitFor(() => expect(runner.read(id)).toMatchObject({ status: 'completed', changes: 0,
    completion: { verification: 'failed', patch: { status: 'missing' } },
  }), { timeout: 5000 })
  expect(await runner.diff(id)).toMatchObject({ base, files: 0, patch: '' })
})

it('复用 T47 工作区，生成可应用的完整补丁并保护索引、文件和分支', async () => {
  const { dir, runner, worktrees, launch, emit, fake, hosts, update, warn } = setup()
  const id = randomUUID()
  const { repo, cwd, base } = await gitProject(dir)
  const prior = await worktrees.create({ id, cwd, base })
  const first = await launch(id, { cwd, worktree: { base }, expectPatch: true })
  expect(await launch(id, { cwd, worktree: { base }, expectPatch: true })).toMatchObject({ id: first.id })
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
  // 并发读取同一任务的差异共用一次结果。
  const [diff, again] = await Promise.all([runner.diff(id), runner.diff(id)])
  expect(again).toBe(diff)
  expect(diff).toMatchObject({ base, head, files: 3, revision: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(runner.read(id).completion?.patch).toEqual({ status: 'ready', files: 3, revision: diff.revision })
  expect(diff.patch).toContain('GIT binary patch')
  expect(diff.patch).toContain('working copy version')
  expect(diff.patch).not.toContain('staged version')
  expect(await readFile(index)).toEqual(before)
  await expect(runGit(repo, ['apply', '--3way', '--check'], { input: diff.patch })).resolves.toMatchObject({ code: 0 })

  // 下一轮撤销上一轮已提交的内容，按实际基准差异计数。
  expect(await runner.send({ id, prompt: 'restore' })).toMatchObject({ status: 'running', turns: 2 })
  await writeFile(join(path, 'file.txt'), 'original\n')
  await rm(join(path, 'actual.bin'))
  emit('codex', 'turn/completed', { threadId, turn: { id: 'turn2', status: 'completed' } })
  await vi.waitFor(() => expect(runner.read(id)).toMatchObject({ status: 'completed', changes: 1 }), { timeout: 5000 })
  await runGit(path, ['add', '-A'])
  const finalHead = await commit(path, 'follow-up')
  // 丢弃时未提交的改动先存成分支上的提交，被忽略的文件随工作区删除。
  await writeFile(join(path, 'pending.txt'), 'unsaved\n')
  await writeFile(join(path, 'local.tmp'), 'build output')
  expect(await runner.cleanup(id)).toMatchObject({ changes: 1, worktree: { ...worktree, path: '' } })
  const snapshot = (await runGit(repo, ['rev-parse', `qn/${id}`])).stdout.trim()
  expect((await runGit(repo, ['rev-parse', `${snapshot}^`])).stdout.trim()).toBe(finalHead)
  expect((await runGit(repo, ['show', `${snapshot}:pending.txt`])).stdout).toBe('unsaved\n')
  await expect(runGit(repo, ['cat-file', '-e', `${snapshot}:local.tmp`])).rejects.toBeTruthy()
  // 清理前先关闭执行会话，Windows 上常驻的 Agent 进程才不会占住工作区目录。
  const closes = fake.codex.handleClientMessage.mock.calls.filter(([, msg]) => msg.method === 'qingcode/thread/release').map(([, msg]) => msg)
  expect(closes.at(-1)).toMatchObject({ params: { threadId } })
  await expect(readFile(join(path, 'file.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  const restarted = new DelegationRunner(dir, hosts, update, warn, worktrees)
  expect(await restarted.cleanup(id)).toEqual(restarted.read(id))
  await expect(restarted.diff(id)).rejects.toMatchObject({ code: 'not_found' })
  await expect(restarted.send({ id, prompt: 'again' })).rejects.toMatchObject({ code: 'not_found' })
  restarted.receive('codex', { method: 'turn/started', params: { threadId, turn: { id: 'manual-turn', status: 'inProgress' } } })
  expect(restarted.read(id)).toMatchObject({ turns: 2, status: 'completed' })
}, 25_000)

it('统计独立工作区改动期间续跑时，旧结果不会覆盖新一轮', async () => {
  const { dir, runner, launch, emit } = setup()
  const { cwd } = await gitProject(dir)
  const id = randomUUID()
  await launch(id, { cwd, worktree: {} })
  await vi.waitFor(() => expect(runner.read(id).status).toBe('running'), { timeout: 5000 })
  const { threadId, worktree } = runner.read(id)
  emit('codex', 'turn/completed', { threadId, turn: { id: 'turn1', status: 'interrupted' } })
  emit('codex', 'turn/started', { threadId, turn: { id: 'manual-turn', status: 'inProgress' } })
  expect(runner.read(id)).toMatchObject({ turns: 2, status: 'running' })
  await writeFile(join(worktree!.path, 'second.txt'), '续跑改动\n')
  emit('codex', 'turn/completed', {
    threadId, turn: { id: 'manual-turn', status: 'completed', items: [{ type: 'agentMessage', text: '已完成修改' }] },
  })
  await vi.waitFor(() => expect(runner.read(id)).toMatchObject({
    turns: 2, status: 'completed', changes: 1, result: '已完成修改',
  }), { timeout: 5000 })
})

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

it('starting 期间上报阶段：共享目录只有 agent，独立工作区先 worktree 再 agent，运行后清空', async () => {
  const { dir, runner, launch, update } = setup()
  const first = await launch('shared')
  expect(first).toMatchObject({ status: 'starting', stage: 'agent' })
  await vi.waitFor(() => expect(runner.read('shared').status).toBe('running'))
  expect(runner.read('shared').stage).toBeUndefined()
  expect(update.mock.calls.map(([task]) => [task.id, task.status, task.stage])).toEqual([['shared', 'starting', 'agent'], ['shared', 'running', undefined]])
  update.mockClear()
  const { cwd } = await gitProject(dir)
  const id = randomUUID()
  expect(await launch(id, { cwd, worktree: {} })).toMatchObject({ stage: 'worktree' })
  await vi.waitFor(() => expect(runner.read(id).status).toBe('running'), { timeout: 5000 })
  expect(update.mock.calls.map(([task]) => [task.status, task.stage])).toEqual([
    ['starting', 'worktree'], ['starting', 'agent'], ['running', undefined],
  ])
}, 15_000)

it('动态至少间隔 2 秒推送，窗口内只保留最新一条，并截断到 200 字符', async () => {
  const { runner, launch, emit, update } = setup()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  await launch('task')
  await vi.waitFor(() => expect(runner.read('task').status).toBe('running'))
  const { threadId } = runner.read('task')
  const activities = () => update.mock.calls.map(([task]) => task.activity).filter((value) => value !== undefined)
  emit('codex', 'item/started', { threadId, turnId: 'turn1', item: { type: 'commandExecution', command: 'pnpm   test' } })
  expect(activities()).toEqual(['$ pnpm test'])
  emit('codex', 'item/completed', { threadId, turnId: 'turn1', item: { type: 'agentMessage', text: '第一段\n\n正在处理' } })
  emit('codex', 'item/started', { threadId, turnId: 'turn1', item: { type: 'mcpToolCall', server: 'docs', tool: 'search' } })
  expect(activities()).toEqual(['$ pnpm test'])
  await vi.advanceTimersByTimeAsync(1999)
  expect(activities()).toEqual(['$ pnpm test'])
  await vi.advanceTimersByTimeAsync(1)
  expect(activities()).toEqual(['$ pnpm test', 'docs/search'])
  // 其他轮次的事件和不认识的条目不更新动态。
  emit('codex', 'item/started', { threadId, turnId: 'other', item: { type: 'commandExecution', command: 'ignored' } })
  emit('codex', 'item/started', { threadId, turnId: 'turn1', item: { type: 'reasoning' } })
  await vi.advanceTimersByTimeAsync(5000)
  expect(activities()).toHaveLength(2)
  emit('codex', 'item/completed', { threadId, turnId: 'turn1', item: { type: 'agentMessage', text: '长'.repeat(500) } })
  expect(runner.read('task').activity).toHaveLength(200)
  expect(runner.read('task').activity!.endsWith('…')).toBe(true)
  // 终态清空动态，窗口内未推送的内容不会在结束后冒出来。
  emit('codex', 'item/started', { threadId, turnId: 'turn1', item: { type: 'webSearch', query: 'late' } })
  emit('codex', 'turn/completed', { threadId, turn: { id: 'turn1', status: 'completed' } })
  await vi.advanceTimersByTimeAsync(5000)
  expect(runner.read('task')).toMatchObject({ status: 'completed' })
  expect(runner.read('task').activity).toBeUndefined()
})

it('waiting 立即推送待审批摘要和待审批项，解决后清除，提问不产生待审批项', async () => {
  const { runner, launch, emit, update, fake } = setup()
  await launch('task')
  await vi.waitFor(() => expect(runner.read('task').status).toBe('running'))
  const { threadId } = runner.read('task')
  emit('codex', 'item/started', { threadId, turnId: 'turn1', item: { type: 'commandExecution', command: 'ls' } })
  emit('codex', 'item/commandExecution/requestApproval', {
    threadId, turnId: 'turn1', command: 'rm -rf build', cwd: '/work', reason: '清理产物',
  }, 'cmd')
  expect(runner.read('task')).toMatchObject({
    status: 'waiting',
    pendingApproval: { requestId: 'cmd', kind: 'command', summary: '$ rm -rf build | cwd: /work | reason: 清理产物' },
    activity: '$ rm -rf build | cwd: /work | reason: 清理产物',
  })
  expect(update.mock.calls.at(-1)?.[0]).toMatchObject({ status: 'waiting', pendingApproval: { requestId: 'cmd' } })
  emit('codex', 'item/fileChange/requestApproval', { threadId, turnId: 'turn1', fileChanges: { 'a.ts': {}, 'b.ts': {} } }, 'patch')
  emit('codex', 'item/tool/requestUserInput', { threadId, turnId: 'turn1', questions: [{ question: '用哪个目录？' }] }, 'ask')
  // 摘要始终取最早的待审批项，提问排在审批之后。
  expect(runner.read('task').pendingApproval).toMatchObject({ requestId: 'cmd' })
  emit('codex', 'serverRequest/resolved', { requestId: 'cmd' })
  expect(runner.read('task')).toMatchObject({ status: 'waiting', pendingApproval: { requestId: 'patch', kind: 'patch', summary: 'a.ts, b.ts' } })
  emit('codex', 'serverRequest/resolved', { requestId: 'patch' })
  expect(runner.read('task')).toMatchObject({ status: 'waiting', activity: '用哪个目录？' })
  expect(runner.read('task').pendingApproval).toBeUndefined()
  // 提问只能由用户回答。
  await expect(Promise.resolve().then(() => runner.approve({ id: 'task', requestId: 'ask', decision: 'accept' }))).rejects.toMatchObject({ code: 'already_resolved' })
  expect(fake.codex.handleClientMessage.mock.calls.some(([, msg]) => String(msg.id) === 'ask')).toBe(false)
  emit('codex', 'serverRequest/resolved', { requestId: 'ask' })
  expect(runner.read('task').status).toBe('running')
  expect(runner.read('task').pendingApproval).toBeUndefined()
  expect(runner.read('task').activity).toBeUndefined()
})

it('主控代批：经官方应答通道单次批准或拒绝，各类审批的应答体不同，用户先答复时返回 already_resolved', async () => {
  const { runner, launch, emit, fake } = setup()
  await launch('task')
  await vi.waitFor(() => expect(runner.read('task').status).toBe('running'))
  const { threadId } = runner.read('task')
  const responses = () => fake.codex.handleClientMessage.mock.calls.map(([, msg]) => msg).filter((msg) => !msg.method)
  emit('codex', 'item/commandExecution/requestApproval', { threadId, turnId: 'turn1', command: 'make' }, 'cmd')
  emit('codex', 'item/permissions/requestApproval', {
    threadId, turnId: 'turn1', reason: '需要网络', permissions: { network: { enabled: true }, fileSystem: { write: ['/x'] }, extra: 1 },
  }, 'perm')
  emit('codex', 'applyPatchApproval', { threadId, turnId: 'turn1', fileChanges: { 'c.ts': {} } }, 'legacy')
  emit('codex', 'execCommandApproval', { threadId, turnId: 'turn1', command: ['git', 'status'] }, 'legacy-exec')

  expect(runner.approve({ id: 'task', requestId: 'cmd', decision: 'accept' })).toMatchObject({ status: 'waiting', pendingApproval: { requestId: 'perm', kind: 'permission' } })
  expect(responses()).toEqual([{ id: 'cmd', result: { decision: 'accept' } }])
  // 同一请求不能重复答复；回执到达前任务仍是 waiting。
  expect(() => runner.approve({ id: 'task', requestId: 'cmd', decision: 'decline' })).toThrow(expect.objectContaining({ code: 'already_resolved' }))
  runner.approve({ id: 'task', requestId: 'perm', decision: 'accept' })
  runner.approve({ id: 'task', requestId: 'legacy', decision: 'decline' })
  runner.approve({ id: 'task', requestId: 'legacy-exec', decision: 'accept' })
  expect(responses().slice(1)).toEqual([
    { id: 'perm', result: { permissions: { network: { enabled: true }, fileSystem: { write: ['/x'] } }, scope: 'turn' } },
    { id: 'legacy', result: { decision: 'denied' } },
    { id: 'legacy-exec', result: { decision: 'approved' } },
  ])
  expect(JSON.stringify(responses())).not.toContain('acceptForSession')
  expect(JSON.stringify(responses())).not.toContain('session')

  emit('codex', 'item/permissions/requestApproval', { threadId, turnId: 'turn1', permissions: { network: {} } }, 'perm2')
  runner.approve({ id: 'task', requestId: 'perm2', decision: 'decline' })
  expect(responses().at(-1)).toEqual({ id: 'perm2', result: { permissions: {}, scope: 'turn' } })

  // 用户先在界面答复：回执清掉待审批项，主控的答复被拒绝，也不会发给 Agent。
  emit('codex', 'item/commandExecution/requestApproval', { threadId, turnId: 'turn1', command: 'deploy' }, 'late')
  emit('codex', 'serverRequest/resolved', { requestId: 'late' })
  const sent = responses().length
  expect(() => runner.approve({ id: 'task', requestId: 'late', decision: 'accept' })).toThrow(expect.objectContaining({ code: 'already_resolved' }))
  expect(responses()).toHaveLength(sent)

  expect(() => runner.approve({ id: 'task', requestId: 'x', decision: 'always' })).toThrow(expect.objectContaining({ code: 'params' }))
  expect(() => runner.approve({ id: 'missing', requestId: 'x', decision: 'accept' })).toThrow(expect.objectContaining({ code: 'not_found' }))
  runner.stop('task')
})

it('任务结束后不能再代批，终态记录里没有待审批项', async () => {
  const { runner, launch, emit } = setup()
  await launch('task')
  await vi.waitFor(() => expect(runner.read('task').status).toBe('running'))
  const { threadId } = runner.read('task')
  emit('codex', 'item/commandExecution/requestApproval', { threadId, turnId: 'turn1', command: 'make' }, 'cmd')
  emit('codex', 'turn/completed', { threadId, turn: { id: 'turn1', status: 'interrupted' } })
  expect(runner.read('task')).toMatchObject({ status: 'interrupted' })
  expect(runner.read('task').pendingApproval).toBeUndefined()
  expect(() => runner.approve({ id: 'task', requestId: 'cmd', decision: 'accept' })).toThrow(expect.objectContaining({ code: 'already_resolved' }))
})
