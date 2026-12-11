import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import type { ManagedGitWorktree } from '@qn/protocol'
import { runGit } from './run'
import { createWorktreeService } from './worktree'

it('复用同一创建请求，清理时保护文件和任务并保留分支', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'qn-worktree-'))
  const repo = path.join(temp, 'project with spaces')
  const state = path.join(temp, 'state')
  const busy = vi.fn(() => false)
  const ctx = { clientId: 1, emit: vi.fn(), onClose: vi.fn(), log: vi.fn() }
  const create = createWorktreeService(state, busy).handlers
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
    expect(await createWorktreeService(state, busy).handlers['git.worktree.create']!(params, ctx)).toEqual(worktree)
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
