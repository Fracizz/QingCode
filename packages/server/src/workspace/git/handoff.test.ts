import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitHandoffPackage, ManagedGitWorktree } from '@qn/protocol'
import type { WorkspaceHandlers } from '../registry'
import { createHandoffHandlers } from './handoff'
import { runGit } from './run'
import { createWorktreeHandlers } from './worktree'

const ID = '7c699b59-fa33-4684-9afe-562754da83b8'
const ctx = { clientId: 1, emit: vi.fn(), onClose: vi.fn(), log: vi.fn() }
const USER = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid']

let temp: string
let source: string
let dest: string
let from: WorkspaceHandlers
let to: WorkspaceHandlers

const git = async (cwd: string, ...args: string[]) => (await runGit(cwd, [...USER, ...args])).stdout.trim()
const host = (name: string) => {
  const state = path.join(temp, name)
  const worktrees = createWorktreeHandlers(state, () => false)
  return { ...worktrees, ...createHandoffHandlers(state, worktrees) }
}
const write = async (root: string, name: string, content: string) => {
  await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true })
  await fs.writeFile(path.join(root, name), content)
}
const pack = async () => {
  const { commits } = await to['git.handoff.refs']!({ cwd: dest }, ctx) as { commits: string[] }
  return await from['git.handoff.export']!({ cwd: source, id: ID, have: commits }, ctx) as GitHandoffPackage
}
const copy = async (size: number) => {
  for (let offset = 0; offset < size;) {
    const { content, length } = await from['git.handoff.read']!({ id: ID, offset }, ctx) as { content: string; length: number }
    await to['git.handoff.write']!({ id: ID, offset, content }, ctx)
    offset += length
  }
}
const restore = ({ sha256, head, snapshot }: GitHandoffPackage, cwd = dest) =>
  to['git.handoff.import']!({ cwd, id: ID, sha256, head, snapshot }, ctx) as Promise<ManagedGitWorktree>

beforeEach(async () => {
  temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qn-handoff-')))
  source = path.join(temp, 'source repo')
  dest = path.join(temp, 'dest')
  from = host('state-a')
  to = host('state-b')
  await fs.mkdir(source)
  await git(source, 'init', '-b', 'main')
  await git(source, 'config', 'core.autocrlf', 'false')
  await write(source, 'kept.txt', 'kept\n')
  await write(source, 'removed.txt', 'removed\n')
  await write(source, 'sub/app.txt', 'v1\n')
  await write(source, '.gitignore', 'ignored.log\n')
  await git(source, 'add', '.')
  await git(source, 'commit', '-m', 'base')
  await git(temp, 'clone', '-c', 'core.autocrlf=false', source, dest)
}, 60_000)
afterEach(() => fs.rm(temp, { recursive: true, force: true, maxRetries: 3 }))

describe('git.handoff', () => {
  it('带走未推送提交和未提交改动，两边原有的分支、索引与文件不变', async () => {
    await git(source, 'switch', '-c', 'feature')
    await write(source, 'sub/app.txt', 'v2\n')
    await git(source, 'commit', '-am', 'local only')
    const head = await git(source, 'rev-parse', 'HEAD')
    await write(source, 'sub/app.txt', 'v3\n')
    await write(source, 'staged.txt', 'staged\n')
    await git(source, 'add', 'staged.txt')
    await write(source, '中文 新文件.txt', 'new\n')
    await write(source, 'ignored.log', 'ignored')
    await write(source, 'nested/auth.json', '{"token":"secret"}')
    await fs.rm(path.join(source, 'removed.txt'))
    // 目标比源多一个提交时，仍能按较早的共同提交衔接。
    await write(dest, 'dest-only.txt', 'dest\n')
    await git(dest, 'add', '.')
    await git(dest, 'commit', '-m', 'dest ahead')
    await write(dest, 'kept.txt', 'dest edit\n')
    const before = [await git(source, 'status', '--porcelain'), await git(dest, 'status', '--porcelain'), await git(dest, 'rev-parse', 'HEAD')]

    const result = await pack()
    expect(result).toMatchObject({ head, branch: 'feature', dirty: true, skipped: ['nested/auth.json'] })
    await copy(result.size)
    const worktree = await restore(result, path.join(dest, 'sub'))

    expect(worktree.projectCwd).toBe(path.join(worktree.cwd, 'sub'))
    expect(await git(worktree.cwd, 'rev-parse', 'HEAD')).toBe(head)
    expect(await fs.readFile(path.join(worktree.cwd, 'sub/app.txt'), 'utf8')).toBe('v3\n')
    expect((await git(worktree.cwd, 'status', '--porcelain', '-z')).split('\0').filter(Boolean).map((line) => line.trim()).sort())
      .toEqual(['?? staged.txt', '?? 中文 新文件.txt', 'D removed.txt', 'M sub/app.txt'].sort())
    expect([await git(source, 'status', '--porcelain'), await git(dest, 'status', '--porcelain'), await git(dest, 'rev-parse', 'HEAD')]).toEqual(before)
    expect(await git(source, 'for-each-ref', 'refs/qn') + await git(dest, 'for-each-ref', 'refs/qn')).toBe('')

    // 回包丢失后重试，不能覆盖用户已经开始的修改。
    await write(worktree.cwd, 'sub/app.txt', 'user edit\n')
    expect(await restore(result, path.join(dest, 'sub'))).toEqual(worktree)
    expect(await fs.readFile(path.join(worktree.cwd, 'sub/app.txt'), 'utf8')).toBe('user edit\n')
  }, 60_000)

  it('工作区干净且提交相同时也能迁移', async () => {
    const result = await pack()
    expect(result).toMatchObject({ dirty: false, skipped: [] })
    await copy(result.size)
    expect(await git((await restore(result)).cwd, 'status', '--porcelain')).toBe('')
  }, 60_000)

  it('数据损坏、没有共同提交或存在冲突时拒绝，不留下工作区', async () => {
    const result = await pack()
    await copy(result.size)
    await to['git.handoff.write']!({ id: ID, offset: 0, content: Buffer.from('broken').toString('base64') }, ctx)
    await expect(restore(result)).rejects.toMatchObject({ code: 'conflict' })
    expect(await to['git.worktree.list']!({ cwd: dest }, ctx)).toEqual({ worktrees: [] })

    await expect(from['git.handoff.export']!({ cwd: source, id: ID, have: ['a'.repeat(40)] }, ctx)).rejects.toMatchObject({ code: 'conflict' })
    await expect(from['git.handoff.export']!({ cwd: source, id: ID, have: ['--all'] }, ctx)).rejects.toMatchObject({ code: 'params' })

    await git(source, 'switch', '-c', 'other')
    await write(source, 'kept.txt', 'other\n')
    await git(source, 'commit', '-am', 'other')
    await git(source, 'switch', 'main')
    await write(source, 'kept.txt', 'main\n')
    await git(source, 'commit', '-am', 'main')
    await git(source, 'merge', 'other').catch(() => undefined)
    await expect(pack()).rejects.toMatchObject({ code: 'conflict' })
  }, 60_000)
})
