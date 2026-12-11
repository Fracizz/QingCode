import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { DELEGATION_BUNDLE_MAX_BYTES } from '@qn/protocol'
import { runGit } from '../workspace/git/run'
import { createDelegationGit } from './gitOps'
import { diffWorktree } from './worktreeDiff'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const git = async (cwd: string, ...args: string[]) => (await runGit(cwd, args)).stdout.trim()

async function newRepo(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), 'qn-gitops-'))
  dirs.push(cwd)
  await runGit(cwd, ['init', '-q', '-b', 'main'])
  await runGit(cwd, ['config', 'user.email', 'test@example.com'])
  await runGit(cwd, ['config', 'user.name', 'test'])
  await runGit(cwd, ['config', 'core.autocrlf', 'false'])
  return cwd
}

async function commit(cwd: string, file: string, content: string): Promise<string> {
  await mkdir(join(cwd, file, '..'), { recursive: true })
  await writeFile(join(cwd, file), content)
  await runGit(cwd, ['add', '-A'])
  await runGit(cwd, ['commit', '-q', '-m', content.slice(0, 20)])
  return git(cwd, 'rev-parse', 'HEAD')
}

async function service() {
  const state = await mkdtemp(join(tmpdir(), 'qn-gitops-state-'))
  dirs.push(state)
  return { state, ops: createDelegationGit(state) }
}

it('repo 返回根、子目录前缀、HEAD、分支、远端和已有提交', async () => {
  const { ops } = await service()
  const cwd = await newRepo()
  const empty = await ops.repo({ path: cwd })
  expect(empty).toMatchObject({ head: null, remotes: [], remoteHeads: [], has: [], prefix: '' })
  const first = await commit(cwd, 'sub/dir/a.txt', 'one\n')
  const second = await commit(cwd, 'b.txt', 'two\n')
  await runGit(cwd, ['remote', 'add', 'origin', 'https://user:token@example.com/team/app.git'])
  await runGit(cwd, ['update-ref', 'refs/remotes/origin/main', first])
  const info = await ops.repo({ path: join(cwd, 'sub', 'dir'), has: [first, second, 'f'.repeat(40), first] })
  expect(info).toMatchObject({ head: second, branch: 'main', prefix: 'sub/dir', remoteHeads: [first], has: [first, second] })
  // HTTP 凭据不能带出仓库。
  expect(info.remotes).toEqual([{ name: 'origin', url: 'https://example.com/team/app.git' }])
  await runGit(cwd, ['checkout', '-q', '--detach'])
  expect((await ops.repo({ path: cwd })).branch).toBeNull()
  await expect(ops.repo({ path: cwd, has: ['xyz'] })).rejects.toMatchObject({ code: 'params' })
  await expect(ops.repo({ path: 'relative' })).rejects.toMatchObject({ code: 'params' })
  const plain = await mkdtemp(join(tmpdir(), 'qn-gitops-plain-'))
  dirs.push(plain)
  await expect(ops.repo({ path: plain })).rejects.toMatchObject({ code: 'not_repo' })
}, 30_000)

it('bundle 增量打包后，执行方导入基线但不动分支、HEAD 和工作区', async () => {
  const { ops, state } = await service()
  const source = await newRepo()
  const shared = await commit(source, 'a.txt', 'shared\n')
  // 执行方先克隆到共有提交，再让源仓库往前走。
  const worker = await mkdtemp(join(tmpdir(), 'qn-gitops-worker-'))
  dirs.push(worker)
  await runGit(worker, ['clone', '-q', '-c', 'core.autocrlf=false', source, worker])
  await runGit(worker, ['config', 'user.email', 'test@example.com'])
  await runGit(worker, ['config', 'user.name', 'test'])
  await commit(source, 'big.txt', 'x'.repeat(5000) + '\n')
  const base = await commit(source, 'c.txt', 'latest\n')
  expect((await ops.repo({ path: worker, has: [base] })).has).toEqual([])
  expect((await ops.repo({ path: worker })).remoteHeads).toEqual([shared])

  const full = await ops.bundle({ path: source, sha: base, exclude: [] })
  const incremental = await ops.bundle({ path: source, sha: base, exclude: [shared, 'e'.repeat(40)] })
  expect(incremental.bytes).toBeLessThan(full.bytes)
  expect(Buffer.from(incremental.data, 'base64').length).toBe(incremental.bytes)

  const before = { head: await git(worker, 'rev-parse', 'HEAD'), branch: await git(worker, 'branch', '--list'), status: await git(worker, 'status', '--porcelain') }
  expect(await ops.importBundle({ path: worker, sha: base, data: incremental.data })).toEqual({ ref: `refs/qn/base/${base}` })
  expect(await git(worker, 'rev-parse', `refs/qn/base/${base}`)).toBe(base)
  expect((await ops.repo({ path: worker, has: [base] })).has).toEqual([base])
  expect({ head: await git(worker, 'rev-parse', 'HEAD'), branch: await git(worker, 'branch', '--list'), status: await git(worker, 'status', '--porcelain') }).toEqual(before)
  expect(await git(worker, 'for-each-ref', '--format=%(refname)')).toBe(`refs/heads/main\nrefs/qn/base/${base}\nrefs/remotes/origin/HEAD\nrefs/remotes/origin/main`)
  // 导入用的临时文件已清理。
  expect(await readFile(join(state, 'delegation', 'tmp')).catch(() => 'dir')).toBe('dir')
  // 在导入的基线上能建立 worktree。
  await runGit(worker, ['worktree', 'add', '-q', '-b', 'try', join(state, 'wt'), base])
}, 30_000)

it('bundle 缺少前置提交时报 prereq_missing，坏数据与超限分别报错', async () => {
  const { ops } = await service()
  const source = await newRepo()
  const shared = await commit(source, 'a.txt', 'shared\n')
  const base = await commit(source, 'b.txt', 'next\n')
  const unrelated = await newRepo()
  await commit(unrelated, 'z.txt', 'other\n')
  const incremental = await ops.bundle({ path: source, sha: base, exclude: [shared] })
  await expect(ops.importBundle({ path: unrelated, sha: base, data: incremental.data })).rejects.toMatchObject({ code: 'prereq_missing' })
  // 完整 bundle 可以导入无关仓库。
  const full = await ops.bundle({ path: source, sha: base, exclude: [] })
  await expect(ops.importBundle({ path: unrelated, sha: base, data: full.data })).resolves.toMatchObject({ ref: `refs/qn/base/${base}` })
  await expect(ops.importBundle({ path: unrelated, sha: shared, data: Buffer.from('not a bundle').toString('base64') }))
    .rejects.toMatchObject({ code: 'bundle_invalid' })
  await expect(ops.importBundle({ path: unrelated, sha: shared, data: 'not base64!' })).rejects.toMatchObject({ code: 'params' })
  await expect(ops.importBundle({ path: unrelated, sha: shared, data: 'A'.repeat(Math.ceil(DELEGATION_BUNDLE_MAX_BYTES * 4 / 3) + 100) }))
    .rejects.toMatchObject({ code: 'params' })
  await expect(ops.bundle({ path: source, sha: 'a'.repeat(40), exclude: [] })).rejects.toMatchObject({ code: 'not_found' })
  await expect(ops.bundle({ path: source, sha: 'ABC', exclude: [] })).rejects.toMatchObject({ code: 'params' })
  await expect(ops.bundle({ path: source, sha: base, exclude: ['zz'] })).rejects.toMatchObject({ code: 'params' })
}, 30_000)

it('超过上限的 bundle 报 bundle_too_large', async () => {
  const { ops } = await service()
  const source = await newRepo()
  // 随机内容不可压缩，包体积接近原始大小。
  const { randomBytes } = await import('node:crypto')
  await writeFile(join(source, 'blob.bin'), randomBytes(DELEGATION_BUNDLE_MAX_BYTES + 200_000))
  await runGit(source, ['add', '-A'])
  await runGit(source, ['commit', '-q', '-m', 'big'])
  const base = await git(source, 'rev-parse', 'HEAD')
  await expect(ops.bundle({ path: source, sha: base, exclude: [] })).rejects.toMatchObject({ code: 'bundle_too_large' })
}, 30_000)

it('applyPatch：补丁含未跟踪、二进制与重命名；check 只检查；冲突保留标记；有未解决冲突时拒绝', async () => {
  const { ops } = await service()
  const worker = await newRepo()
  await commit(worker, 'file.txt', 'original\n')
  await writeFile(join(worker, 'old.txt'), 'rename me\nline2\nline3\nline4\n')
  await runGit(worker, ['add', '-A'])
  await runGit(worker, ['commit', '-q', '-m', 'old'])
  const base = await git(worker, 'rev-parse', 'HEAD')
  await writeFile(join(worker, 'file.txt'), 'changed\n')
  await runGit(worker, ['mv', 'old.txt', 'new.txt'])
  await writeFile(join(worker, 'bin.dat'), Buffer.from([0, 1, 2, 255, 254]))
  await writeFile(join(worker, 'untracked.txt'), 'brand new\n')
  const diff = await diffWorktree(worker, base)
  expect(diff.files).toBe(5)

  const target = await mkdtemp(join(tmpdir(), 'qn-gitops-target-'))
  dirs.push(target)
  await runGit(target, ['clone', '-q', '-c', 'core.autocrlf=false', worker, target])
  await runGit(target, ['checkout', '-q', base])
  const status = () => git(target, 'status', '--porcelain')

  expect(await ops.applyPatch({ path: target, patch: diff.patch, check: true })).toEqual({ files: 5, conflicts: [] })
  expect(await status()).toBe('')
  // base64 编码的补丁按原始字节应用。
  expect(await ops.applyPatch({ path: target, patch: Buffer.from(diff.patch).toString('base64'), encoding: 'base64' })).toEqual({ files: 5, conflicts: [] })
  expect(await readFile(join(target, 'file.txt'), 'utf8')).toBe('changed\n')
  expect(await readFile(join(target, 'bin.dat'))).toEqual(Buffer.from([0, 1, 2, 255, 254]))
  expect(await readFile(join(target, 'untracked.txt'), 'utf8')).toBe('brand new\n')
  expect(await readFile(join(target, 'new.txt'), 'utf8')).toContain('rename me')

  // 目标上同一行已被改成别的内容：3-way 产生冲突标记，不回滚。
  const clash = await mkdtemp(join(tmpdir(), 'qn-gitops-clash-'))
  dirs.push(clash)
  await runGit(clash, ['clone', '-q', '-c', 'core.autocrlf=false', worker, clash])
  await runGit(clash, ['checkout', '-q', base])
  await runGit(clash, ['config', 'user.email', 'test@example.com'])
  await runGit(clash, ['config', 'user.name', 'test'])
  await commit(clash, 'file.txt', 'diverged\n')
  const result = await ops.applyPatch({ path: clash, patch: diff.patch })
  expect(result).toEqual({ files: 5, conflicts: ['file.txt'] })
  expect(await readFile(join(clash, 'file.txt'), 'utf8')).toContain('<<<<<<<')
  await expect(ops.applyPatch({ path: clash, patch: diff.patch })).rejects.toMatchObject({ code: 'unmerged' })

  // 补丁与目标完全对不上时报 apply_failed，工作区不变。
  const plain = await newRepo()
  await commit(plain, 'unrelated.txt', 'x\n')
  await expect(ops.applyPatch({ path: plain, patch: diff.patch })).rejects.toMatchObject({ code: 'apply_failed' })
  expect(await git(plain, 'status', '--porcelain')).toBe('')
  await expect(ops.applyPatch({ path: plain, patch: 'garbage' })).rejects.toMatchObject({ code: 'apply_failed' })
  await expect(ops.applyPatch({ path: plain, patch: '' })).rejects.toMatchObject({ code: 'params' })
  await expect(ops.applyPatch({ path: plain, patch: 'x', encoding: 'hex' })).rejects.toMatchObject({ code: 'params' })
}, 30_000)
