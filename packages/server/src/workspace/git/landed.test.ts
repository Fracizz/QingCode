import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { LandedReader, supportsMergeTree } from './landed'
import * as command from './run'

let dir: string
let cwd: string
let reader: LandedReader
const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const commit = (name: string) => {
  fs.writeFileSync(path.join(cwd, name), name)
  git('add', name)
  git('commit', '-qm', name)
}
const point = (name: string) => git('update-ref', 'refs/remotes/origin/main', name)
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-land-test-'))
  cwd = path.join(dir, 'repo')
  fs.mkdirSync(cwd)
  git('init', '-qb', 'main')
  git('config', 'user.name', 'Tests')
  git('config', 'user.email', 'tests@example.invalid')
  reader = new LandedReader(dir)
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

it('handles unborn HEAD, no remote, detached HEAD, explicit target and concurrent locks', async () => {
  expect(await reader.read(cwd, 'refs/remotes/origin/main')).toBeNull()
  commit('a')
  expect(await reader.read(cwd, 'refs/remotes/origin/main')).toBeNull()
  point('HEAD')
  commit('b')
  expect(await reader.read(cwd, 'refs/remotes/origin/main')).toMatchObject({ state: 'ahead', branch: 'main', count: 1, linked: false })
  git('update-ref', 'refs/remotes/origin/stable', 'HEAD')
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/stable')
  git('switch', '-q', '--detach')
  fs.writeFileSync(path.join(cwd, '.git/index.lock'), '')
  expect(await reader.read(cwd, 'refs/remotes/origin/stable')).toMatchObject({ state: 'landed', base: 'origin/stable', branch: git('rev-parse', 'HEAD').slice(0, 10) })
  fs.writeFileSync(path.join(cwd, 'b'), 'changed')
  expect(await reader.read(cwd, 'refs/remotes/origin/main')).toMatchObject({ state: 'dirty' })
})

it.each(['merge', 'squash', 'rebase'])('recognizes %s and subsequent unrelated commits', async (mode) => {
  commit('a')
  git('switch', '-qc', 'topic')
  commit('b')
  commit('c')
  git('switch', '-q', 'main')
  commit('d')
  if (mode === 'rebase') git('cherry-pick', 'topic~2..topic')
  else if (mode === 'merge') git('merge', '--no-edit', 'topic')
  else {
    git('merge', '--squash', 'topic')
    git('commit', '-qm', 'squashed')
  }
  commit('e')
  point('main')
  git('switch', '-q', 'topic')
  const before = git('count-objects', '-v')
  const modern = supportsMergeTree(git('--version'))
  expect((await reader.read(cwd, 'refs/remotes/origin/main'))?.state).toBe(modern || mode === 'merge' ? 'landed' : 'ahead')
  expect(git('count-objects', '-v')).toBe(before)
  expect((await new LandedReader(dir, false).read(cwd, 'refs/remotes/origin/main'))?.state).toBe(mode === 'merge' ? 'landed' : 'ahead')
  expect(supportsMergeTree('git version 2.37.9.windows.1')).toBe(false)
})

it('coalesces 20 linked trees, persists comparisons and leaves objects unchanged', async () => {
  commit('a')
  point('HEAD')
  commit('b')
  const trees = Array.from({ length: 20 }, (_, i) => path.join(dir, 'wt' + i))
  for (const tree of trees) git('worktree', 'add', '-q', '--detach', tree)
  const before = git('count-objects', '-v')
  const spy = vi.spyOn(command, 'runGit')
  const start = process.cpuUsage()
  const clock = performance.now()
  const results = await Promise.all(trees.map((tree) => reader.read(tree, 'refs/remotes/origin/main')))
  expect(results.every((r) => r?.linked && r.count === 1)).toBe(true)
  await new LandedReader(dir).read(trees[0]!, 'refs/remotes/origin/main')
  expect(spy.mock.calls.filter(([, args]) => args.includes('rev-list'))).toHaveLength(1)
  expect(git('count-objects', '-v')).toBe(before)
  console.info({ commands: spy.mock.calls.length, elapsed: performance.now() - clock, cpu: process.cpuUsage(start) })
}, 20000)

it('PR 查询不扫描工作区或比较提交，默认分支和游离 HEAD 不查 gh', async () => {
  const { PullReader } = await import('./pullRequests')
  const pulls = vi.spyOn(PullReader.prototype, 'read').mockResolvedValue({ checkedAt: 123 })
  const spy = vi.spyOn(command, 'runGit')
  commit('a')
  point('HEAD')
  git('remote', 'add', 'origin', 'https://github.com/org/repo.git')
  expect(await reader.pullDetails(cwd, undefined)).toEqual({ status: null })
  git('switch', '-qc', 'test')
  commit('b')
  const result = await Promise.all([reader.pullDetails(cwd, undefined), reader.pullDetails(cwd, undefined)])
  expect(result[0]).toEqual({ status: { branch: 'test', linked: false, pull: { checkedAt: 123 } } })
  git('switch', '-q', '--detach')
  expect(await reader.pullDetails(cwd, undefined)).toEqual({ status: null })
  expect(pulls).toHaveBeenCalledExactlyOnceWith(cwd, 'org/repo', 'test', git('rev-parse', 'HEAD'))
  expect(spy.mock.calls.every(([, args]) => !args.some((arg) => ['status', 'diff', 'rev-list', 'merge-tree'].includes(arg)))).toBe(true)
})

it('工作区按创建分支实时比较，显式目标覆盖创建分支，旧记录不猜测目标', async () => {
  const { createWorktreeHandlers } = await import('./worktree')
  const ctx = { clientId: 1, emit: vi.fn(), onClose: vi.fn(), log: vi.fn() }
  const id = '7c699b59-fa33-4684-9afe-562754da83b8'
  const handlers = createWorktreeHandlers(dir, () => false)
  const status = (targetRef?: string) => handlers['git.worktree.landed']!({ cwd, id, targetRef }, ctx)
  commit('a')
  point('HEAD')
  git('switch', '-qc', 'test')
  commit('b')
  const wt = await handlers['git.worktree.create']!({ cwd, id }, ctx) as { cwd: string; branch: string }
  git('switch', '-q', 'main')
  expect(await handlers['git.worktree.landed']!({ cwd }, ctx)).toEqual({ status: null })
  expect(await status()).toMatchObject({ status: { state: 'landed', base: 'test', remote: false } })
  expect(await status('refs/remotes/origin/main')).toMatchObject({ status: { state: 'ahead', count: 1, base: 'origin/main' } })
  expect(await status('refs/heads/' + wt.branch)).toEqual({ status: null })
  expect(await status('--all')).toEqual({ status: null })
  fs.writeFileSync(path.join(wt.cwd, 'c'), 'c')
  expect(await status()).toMatchObject({ status: { state: 'dirty' } })
  git('-C', wt.cwd, 'add', 'c')
  git('-C', wt.cwd, 'commit', '-qm', 'c')
  expect(await status()).toMatchObject({ status: { state: 'ahead', count: 1 } })
  git('branch', '-f', 'test', wt.branch)
  expect(await status()).toMatchObject({ status: { state: 'landed', base: 'test' } })
  git('branch', '-D', 'test')
  expect(await status()).toEqual({ status: null })
  const metadata = path.join(dir, 'worktree-metadata', id + '.json')
  const record = JSON.parse(fs.readFileSync(metadata, 'utf8'))
  delete record.targetRef
  fs.writeFileSync(metadata, JSON.stringify(record))
  expect(await status()).toEqual({ status: null })
  expect(await status('refs/heads/main')).toMatchObject({ status: { state: 'ahead', count: 2 } })
})
