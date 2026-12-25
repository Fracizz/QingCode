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

it('handles unborn HEAD, no remote, detached HEAD, origin HEAD priority and concurrent locks', async () => {
  expect(await reader.read(cwd)).toBeNull()
  commit('a')
  expect(await reader.read(cwd)).toBeNull()
  point('HEAD')
  commit('b')
  expect(await reader.read(cwd)).toMatchObject({ state: 'ahead', branch: 'main', count: 1, linked: false })
  git('update-ref', 'refs/remotes/origin/stable', 'HEAD')
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/stable')
  git('switch', '-q', '--detach')
  fs.writeFileSync(path.join(cwd, '.git/index.lock'), '')
  expect(await reader.read(cwd)).toMatchObject({ state: 'landed', base: 'origin/stable', branch: git('rev-parse', 'HEAD').slice(0, 10) })
  fs.writeFileSync(path.join(cwd, 'b'), 'changed')
  expect(await reader.read(cwd)).toMatchObject({ state: 'dirty' })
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
  expect((await reader.read(cwd))?.state).toBe(modern || mode === 'merge' ? 'landed' : 'ahead')
  expect(git('count-objects', '-v')).toBe(before)
  expect((await new LandedReader(dir, false).read(cwd))?.state).toBe(mode === 'merge' ? 'landed' : 'ahead')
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
  const results = await Promise.all(trees.map((tree) => reader.read(tree)))
  expect(results.every((r) => r?.linked && r.count === 1)).toBe(true)
  await new LandedReader(dir).read(trees[0]!)
  expect(spy.mock.calls.filter(([, args]) => args.includes('rev-list'))).toHaveLength(1)
  expect(git('count-objects', '-v')).toBe(before)
  console.info({ commands: spy.mock.calls.length, elapsed: performance.now() - clock, cpu: process.cpuUsage(start) })
}, 20000)
