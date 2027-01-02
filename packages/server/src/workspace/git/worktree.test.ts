import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import type { ManagedGitWorktree, WorktreeCleanupCheck } from '@qn/protocol'
import { runGit } from './run'
import { createWorktreeHandlers } from './worktree'

it('复用同一创建请求，清理时保护文件和任务并保留分支', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'qn-worktree-'))
  const repo = path.join(temp, 'project with spaces')
  const state = path.join(temp, 'state')
  const busy = vi.fn(() => false)
  const ctx = { clientId: 1, emit: vi.fn(), onClose: vi.fn(), log: vi.fn() }
  const create = createWorktreeHandlers(state, busy)
  const id = '7c699b59-fa33-4684-9afe-562754da83b8'
  const source = path.join(repo, 'nested')
  const params = { cwd: source, id }
  try {
    await fs.mkdir(repo)
    await runGit(repo, ['init'])
    await fs.writeFile(path.join(repo, 'example.txt'), '原始文件')
    await fs.writeFile(path.join(repo, '.gitignore'), 'local.tmp\n')
    await fs.mkdir(source)
    await fs.writeFile(path.join(source, 'readme.txt'), '子项目')
    await runGit(repo, ['add', '--', '.'])
    const tree = (await runGit(repo, ['write-tree'])).stdout.trim()
    const commit = (await runGit(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit-tree', tree, '-m', 'fixture'])).stdout.trim()
    await runGit(repo, ['update-ref', 'HEAD', commit])

    const worktree = await create['git.worktree.create']!(params, ctx) as ManagedGitWorktree
    expect(worktree).toMatchObject({ id, cwd: path.join(state, 'worktrees', id), branch: `qn/${id}` })
    expect(worktree.projectCwd).toBe(path.join(worktree.cwd, 'nested'))
    expect(await fs.readFile(path.join(worktree.cwd, 'example.txt'), 'utf8')).toBe('原始文件')
    expect(await createWorktreeHandlers(state, busy)['git.worktree.create']!(params, ctx)).toEqual(worktree)
    expect(await create['git.worktree.list']!({ cwd: worktree.cwd }, ctx)).toEqual({ worktrees: [worktree] })
    expect((await runGit(repo, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(commit)

    await fs.writeFile(path.join(worktree.cwd, 'local.tmp'), '不能删除')
    await expect(create['git.worktree.remove']!(params, ctx)).rejects.toMatchObject({ code: 'not_empty' })
    expect(await fs.readFile(path.join(worktree.cwd, 'local.tmp'), 'utf8')).toBe('不能删除')
    await fs.unlink(path.join(worktree.cwd, 'local.tmp'))
    busy.mockReturnValue(true)
    await expect(create['git.worktree.remove']!(params, ctx)).rejects.toMatchObject({ code: 'conflict' })
    busy.mockReturnValue(false)
    await create['git.worktree.remove']!(params, ctx)
    expect(await create['git.worktree.list']!({ cwd: repo }, ctx)).toEqual({ worktrees: [] })
    expect((await runGit(repo, ['rev-parse', worktree.branch])).stdout.trim()).toBe(commit)
  } finally {
    await fs.rm(temp, { recursive: true, force: true })
  }
})

it('deletes only the ignored files the user confirmed', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'qn-worktree-'))
  const repo = path.join(temp, 'repo')
  const state = path.join(temp, 'state')
  const outside = path.join(temp, 'shared')
  const ctx = { clientId: 1, emit: vi.fn(), onClose: vi.fn(), log: vi.fn() }
  const handlers = createWorktreeHandlers(state, () => false)
  const params = { cwd: repo, id: '7c699b59-fa33-4684-9afe-562754da83b9' }
  const check = () => handlers['git.worktree.cleanupCheck']!(params, ctx) as Promise<WorktreeCleanupCheck>
  const remove = (discardIgnored?: string) => handlers['git.worktree.remove']!({ ...params, discardIgnored }, ctx)
  try {
    await fs.mkdir(repo)
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, 'keep.txt'), 'shared')
    await runGit(repo, ['init'])
    await fs.writeFile(path.join(repo, '.gitignore'), 'node_modules/\n.env*\n')
    await runGit(repo, ['add', '--', '.'])
    await runGit(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture'])
    const { cwd } = await handlers['git.worktree.create']!(params, ctx) as ManagedGitWorktree
    expect(await check()).toMatchObject({ changed: false, ignored: [], ignoredTotal: 0 })

    await fs.mkdir(path.join(cwd, 'node_modules/pkg'), { recursive: true })
    await fs.writeFile(path.join(cwd, 'node_modules/pkg/index.js'), '')
    await fs.symlink(outside, path.join(cwd, 'node_modules/linked'), 'junction')
    await fs.writeFile(path.join(cwd, '.env 本地'), 'KEY=1')
    const first = await check()
    expect(first).toMatchObject({ changed: false, ignored: ['.env 本地', 'node_modules'], ignoredTotal: 2 })
    await expect(remove()).rejects.toMatchObject({ code: 'not_empty' })

    await fs.writeFile(path.join(cwd, '.env.new'), 'KEY=2')
    await expect(remove(first.confirmation)).rejects.toMatchObject({ code: 'conflict' })
    const second = await check()
    await fs.writeFile(path.join(cwd, 'notes.txt'), 'untracked')
    expect(await check()).toMatchObject({ changed: true })
    await expect(remove(second.confirmation)).rejects.toMatchObject({ code: 'not_empty' })
    await fs.unlink(path.join(cwd, 'notes.txt'))

    // Git refuses a locked worktree, so everything that was set aside has to come back.
    await runGit(repo, ['worktree', 'lock', '--', cwd])
    await expect(remove(second.confirmation)).rejects.toThrow()
    expect(await check()).toEqual(second)
    await runGit(repo, ['worktree', 'unlock', '--', cwd])

    await remove(second.confirmation)
    await expect(fs.access(cwd)).rejects.toThrow()
    await vi.waitFor(async () => expect(await fs.readdir(path.join(state, 'worktree-trash'))).toEqual([]))
    expect(await fs.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('shared')
  } finally {
    await fs.rm(temp, { recursive: true, force: true })
  }
})
