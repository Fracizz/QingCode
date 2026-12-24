import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { gitWorktreeLocate } from './locate'
import { runGit } from './run'

it('在同仓库的其他工作区按相对路径查找，多个匹配取最近修改的', async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qn-locate-')))
  const repo = path.join(temp, 'repo')
  const first = path.join(temp, '工作区 one')
  const second = path.join(temp, 'two')
  try {
    await fs.mkdir(repo)
    await runGit(repo, ['init'])
    const tree = (await runGit(repo, ['write-tree'])).stdout.trim()
    const commit = (await runGit(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit-tree', tree, '-m', 'fixture'])).stdout.trim()
    await runGit(repo, ['update-ref', 'HEAD', commit])
    for (const root of [first, second]) {
      await runGit(repo, ['worktree', 'add', '--detach', '--', root, commit])
      await fs.mkdir(path.join(root, 'agent', 'cmd'), { recursive: true })
      await fs.writeFile(path.join(root, 'agent', 'cmd', 'view.go'), 'package main')
    }
    const relative = path.join('agent', 'cmd', 'view.go')
    await fs.utimes(path.join(second, relative), 1, 1)
    // 会话目录里连 agent 目录都没有。
    expect(await gitWorktreeLocate({ path: path.join(repo, relative) })).toEqual({ path: path.join(first, relative), root: first })
    await fs.rm(path.join(first, relative))
    expect(await gitWorktreeLocate({ path: path.join(repo, relative) })).toEqual({ path: path.join(second, relative), root: second })
    expect(await gitWorktreeLocate({ path: path.join(repo, 'none.go') })).toEqual({ path: null })
    expect(await gitWorktreeLocate({ path: path.join(temp, 'none.go') })).toEqual({ path: null })
  } finally {
    await fs.rm(temp, { recursive: true, force: true })
  }
})
