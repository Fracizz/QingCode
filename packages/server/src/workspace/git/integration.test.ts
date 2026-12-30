import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GitCommit, GitStatusResult, WorkspaceMethod, WorkspaceMethods } from '@qn/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceContext } from '../registry'
import { gitHandlers } from './index'
import * as gitRunner from './run'

const dirs: string[] = []
const ctx: WorkspaceContext = {
  clientId: 1,
  emit() {},
  onClose() {},
  log() {},
}

async function call<T>(method: WorkspaceMethod, params: Record<string, unknown>): Promise<T> {
  const handler = gitHandlers[method]
  if (!handler) throw new Error(`未登记处理方法: ${method}`)
  return (await handler(params, ctx)) as T
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C', ...env },
  })
}

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function makeRepo(): string {
  const dir = tempDir('qn-git-it-')
  git(dir, ['init', '-q', '-b', 'main'])
  git(dir, ['config', 'user.name', 'Tester'])
  git(dir, ['config', 'user.email', 'tester@example.com'])
  git(dir, ['config', 'commit.gpgsign', 'false'])
  git(dir, ['config', 'core.autocrlf', 'false'])
  return dir
}

function write(dir: string, name: string, content: string | Buffer): void {
  fs.writeFileSync(path.join(dir, name), content)
}

function read(dir: string, name: string): string {
  return fs.readFileSync(path.join(dir, name), 'utf8')
}

function commitAll(dir: string, message: string, date?: string): string {
  git(dir, ['add', '.'])
  git(dir, ['commit', '-qm', message], date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : undefined)
  return git(dir, ['rev-parse', 'HEAD']).trim()
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('git.* 集成（os.tmpdir() 下的真实仓库）', () => {
  it('全部方法都已登记', () => {
    const methods: WorkspaceMethod[] = [
      'git.status',
      'git.branchStatus',
      'git.workspaceInfo',
      'git.diff',
      'git.diffStat',
      'git.show',
      'git.stage',
      'git.unstage',
      'git.discard',
      'git.commit',
      'git.branches',
      'git.switch',
      'git.remotes',
      'git.fetch',
      'git.pull',
      'git.push',
      'git.log',
      'git.commitFiles',
    ]
    expect(methods.every((method) => typeof gitHandlers[method] === 'function')).toBe(true)
  })

  it('recognizes local repositories and external worktrees, including nested and detached checkouts', async () => {
    const info = (cwd: string) => call('git.workspaceInfo', { cwd })
    const outside = tempDir('qn-nonrepo-')
    expect(await info(outside)).toBeNull()
    const repo = makeRepo()
    const root = fs.realpathSync(repo)
    expect(await info(repo)).toEqual({ root, branch: 'main', linked: false })
    fs.mkdirSync(path.join(repo, 'sub'))
    write(repo, 'sub/file', 'base')
    commitAll(repo, 'base')
    expect(await info(path.join(repo, 'sub'))).toEqual({ root, branch: 'main', linked: false })
    const linked = path.join(outside, 'other checkout')
    git(repo, ['worktree', 'add', '-q', '-b', 'topic/test', linked])
    const nested = path.join(linked, 'sub')
    expect(await info(nested)).toEqual({ root: fs.realpathSync(linked), branch: 'topic/test', linked: true })
    git(linked, ['switch', '-q', '--detach'])
    expect(await info(nested)).toEqual({ root: fs.realpathSync(linked), branch: null, linked: true })
  })

  it('git.branchStatus 区分空分支、已分叉上游和分离 HEAD', async () => {
    const cwd = makeRepo()
    type BranchStatus = WorkspaceMethods['git.branchStatus']['result']
    const root = fs.realpathSync(cwd)
    await expect(call<BranchStatus>('git.branchStatus', { cwd })).resolves.toEqual({ root, branch: 'main', ahead: 0, behind: 0 })
    write(cwd, 'base.txt', 'base')
    const common = commitAll(cwd, 'base')
    git(cwd, ['branch', 'upstream'])
    git(cwd, ['switch', 'upstream'])
    write(cwd, 'upstream.txt', 'upstream')
    commitAll(cwd, 'upstream')
    git(cwd, ['switch', 'main'])
    git(cwd, ['branch', '--set-upstream-to=upstream', 'main'])
    write(cwd, 'local.txt', 'local')
    commitAll(cwd, 'local')
    write(cwd, 'untracked.txt', 'untracked')
    await expect(call<BranchStatus>('git.branchStatus', { cwd })).resolves.toEqual({
      root, branch: 'main', upstream: 'upstream', ahead: 1, behind: 1,
    })
    git(cwd, ['switch', '--detach', common])
    await expect(call<BranchStatus>('git.branchStatus', { cwd })).resolves.toEqual({ root, branch: null, ahead: 0, behind: 0 })
  })

  it('从子目录读取独立工作树的根目录和分支', async () => {
    const cwd = makeRepo()
    git(cwd, ['commit', '--allow-empty', '-qm', 'base'])
    const worktree = path.join(tempDir('qn-git-worktree-'), 'linked worktree')
    git(cwd, ['worktree', 'add', '-qb', 'feature', worktree])
    const nested = path.join(worktree, 'src')
    fs.mkdirSync(nested)
    await expect(call('git.branchStatus', { cwd: nested })).resolves.toEqual({
      root: fs.realpathSync(worktree), branch: 'feature', ahead: 0, behind: 0,
    })
  })

  it('git.remotes 按 cwd 查找最近的仓库并返回可复制的抓取地址', async () => {
    const outer = makeRepo()
    const inner = path.join(outer, 'nested repo')
    fs.mkdirSync(inner)
    git(inner, ['init', '-q', '-b', 'main'])
    git(outer, ['remote', 'add', 'origin', 'https://example.invalid/outer.git'])
    git(inner, ['remote', 'add', 'origin', 'https://example.invalid/inner.git'])
    git(inner, ['remote', 'set-url', '--add', 'origin', 'https://fake-user:fake-token@example.invalid/mirror.git'])
    git(inner, ['remote', 'set-url', '--push', 'origin', 'https://example.invalid/push.git'])
    git(inner, ['remote', 'add', 'Team.Upstream', 'git@example.invalid:team/repo.git'])
    const cwd = path.join(inner, 'src')
    fs.mkdirSync(cwd)

    type Result = WorkspaceMethods['git.remotes']['result']
    expect(await call<Result>('git.remotes', { cwd: outer })).toEqual({
      remotes: [{ name: 'origin', url: 'https://example.invalid/outer.git' }],
    })
    const { remotes } = await call<Result>('git.remotes', { cwd })
    expect(remotes).toHaveLength(3)
    expect(remotes).toEqual(expect.arrayContaining([
      { name: 'origin', url: 'https://example.invalid/inner.git' },
      { name: 'origin', url: 'https://example.invalid/mirror.git' },
      { name: 'Team.Upstream', url: 'git@example.invalid:team/repo.git' },
    ]))
  }, 30_000)

  it('git.remotes 对未配置远端的仓库返回空列表', async () => {
    expect(await call('git.remotes', { cwd: makeRepo() })).toEqual({ remotes: [] })
  }, 30_000)

  it('git.status：空仓库、root、分支头', async () => {
    const dir = makeRepo()
    const status = await call<GitStatusResult>('git.status', { cwd: dir })
    expect(status.branch).toBe('main')
    expect(status.head).toBeNull()
    expect(status.ahead).toBe(0)
    expect(status.behind).toBe(0)
    expect(status.files).toEqual([])
    expect(status.root.replace(/\\/g, '/').toLowerCase()).toBe(
      path.resolve(dir).replace(/\\/g, '/').toLowerCase(),
    )
  }, 30_000)

  it('cwd 可以是仓库内任意子目录；空仓库 branches 仍有当前分支', async () => {
    const dir = makeRepo()
    fs.mkdirSync(path.join(dir, 'src', 'nested'), { recursive: true })
    write(dir, path.join('src', 'nested', 'a.txt'), 'a\n')
    commitAll(dir, 'init')
    const sub = path.join(dir, 'src', 'nested')

    const status = await call<GitStatusResult>('git.status', { cwd: sub })
    expect(status.root.replace(/\\/g, '/').toLowerCase()).toBe(
      path.resolve(dir).replace(/\\/g, '/').toLowerCase(),
    )
    expect(status.files).toEqual([])

    write(dir, path.join('src', 'nested', 'a.txt'), 'a\nb\n')
    const changed = await call<GitStatusResult>('git.status', { cwd: sub })
    expect(changed.files[0]?.path).toBe('src/nested/a.txt')
    const diff = await call<{ diff: string }>('git.diff', {
      cwd: sub,
      path: path.join(sub, 'a.txt'),
    })
    expect(diff.diff).toContain('+b')

    const empty = makeRepo()
    expect(await call('git.branches', { cwd: empty })).toEqual({
      current: 'main',
      local: [],
      remote: [],
    })
  }, 30_000)

  it('git.status：修改、暂存、未跟踪、重命名', async () => {
    const dir = makeRepo()
    write(dir, 'base.txt', 'one\n')
    commitAll(dir, 'init')
    write(dir, 'base.txt', 'one\ntwo\n')
    write(dir, 'untracked file.txt', 'u\n')
    write(dir, 'staged.txt', 's\n')
    git(dir, ['add', 'staged.txt'])

    const status = await call<GitStatusResult>('git.status', { cwd: dir })
    expect(status.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'base.txt', index: '.', worktree: 'M' }),
        expect.objectContaining({ path: 'untracked file.txt', index: '?', worktree: '?' }),
        expect.objectContaining({ path: 'staged.txt', index: 'A', worktree: '.' }),
      ]),
    )

    commitAll(dir, 'second')
    git(dir, ['mv', 'staged.txt', 'renamed.txt'])
    const renamed = await call<GitStatusResult>('git.status', { cwd: dir })
    expect(renamed.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'renamed.txt', origPath: 'staged.txt', index: 'R' }),
      ]),
    )
  }, 30_000)

  it('git.stage / git.commit / git.log / git.commitFiles', async () => {
    const dir = makeRepo()
    write(dir, 'a.txt', 'a\n')
    const first = commitAll(dir, 'init')
    write(dir, 'b.txt', 'b\n')

    await call('git.stage', { cwd: dir, paths: [path.join(dir, 'b.txt')] })
    const { commit } = await call<{ commit: string }>('git.commit', {
      cwd: dir,
      message: 'add b\n\n中文 & "quotes"',
    })
    expect(commit).toMatch(/^[0-9a-f]{40}$/)

    const log = await call<{ commits: GitCommit[] }>('git.log', { cwd: dir })
    expect(log.commits).toHaveLength(2)
    expect(log.commits[0]).toMatchObject({
      hash: commit,
      parents: [first],
      author: 'Tester',
      email: 'tester@example.com',
      subject: 'add b',
    })
    expect(log.commits[0]?.date).toBeGreaterThan(1_000_000_000_000)

    const skipped = await call<{ commits: GitCommit[] }>('git.log', {
      cwd: dir,
      limit: 1,
      skip: 1,
    })
    expect(skipped.commits).toHaveLength(1)
    expect(skipped.commits[0]?.subject).toBe('init')

    const byPath = await call<{ commits: GitCommit[] }>('git.log', {
      cwd: dir,
      path: path.join(dir, 'a.txt'),
    })
    expect(byPath.commits.map((item) => item.subject)).toEqual(['init'])

    const files = await call<{ files: Array<{ path: string; status: string }> }>(
      'git.commitFiles',
      { cwd: dir, commit },
    )
    expect(files.files).toEqual([{ path: 'b.txt', status: 'A' }])
    const rootFiles = await call<{ files: Array<{ path: string; status: string }> }>(
      'git.commitFiles',
      { cwd: dir, commit: first },
    )
    expect(rootFiles.files).toEqual([{ path: 'a.txt', status: 'A' }])

    const empty = makeRepo()
    expect(await call<{ commits: GitCommit[] }>('git.log', { cwd: empty })).toEqual({
      commits: [],
    })
  }, 30_000)

  it('git.log 在时间戳乱序的合并中仍把父提交排在子提交之后', async () => {
    const cwd = makeRepo()
    const date = (day: number) => `2020-01-0${day}T00:00:00Z`
    write(cwd, 'base.txt', 'base')
    const base = commitAll(cwd, 'base', date(5))
    git(cwd, ['switch', '-qc', 'side'])
    write(cwd, 'side.txt', 'side')
    const side = commitAll(cwd, 'side', date(6))
    git(cwd, ['switch', '-q', 'main'])
    write(cwd, 'main.txt', 'main')
    const main = commitAll(cwd, 'main', date(1))
    git(cwd, ['merge', '-q', '--no-ff', '-m', 'merge', 'side'], { GIT_COMMITTER_DATE: date(7) })
    const head = git(cwd, ['rev-parse', 'HEAD']).trim()

    type Result = WorkspaceMethods['git.log']['result']
    const { commits } = await call<Result>('git.log', { cwd, limit: 3 })
    expect(commits[0]).toMatchObject({ hash: head, parents: [main, side] })
    expect(commits.slice(1).map(({ hash }) => hash)).toEqual(expect.arrayContaining([main, side]))
    expect(await call<Result>('git.log', { cwd, skip: 2, limit: 2 })).toMatchObject({
      commits: [{ hash: commits[2]!.hash }, { hash: base }],
    })
  })

  it('git.log 标出当前分支、其他本地分支、远端分支、标签和分离 HEAD', async () => {
    const cwd = makeRepo()
    write(cwd, 'a.txt', 'a')
    const first = commitAll(cwd, 'first')
    git(cwd, ['tag', '-a', 'v1', '-m', 'v1'])
    git(cwd, ['branch', 'feat/旧'])
    write(cwd, 'a.txt', 'b')
    const second = commitAll(cwd, 'second')
    git(cwd, ['update-ref', 'refs/remotes/origin/main', second])
    git(cwd, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])
    write(cwd, 'a.txt', 'c')
    git(cwd, ['stash', '-q'])

    type Result = WorkspaceMethods['git.log']['result']
    const byHash = async () => new Map((await call<Result>('git.log', { cwd })).commits.map(({ hash, refs }) => [hash, refs]))
    const refs = await byHash()
    expect(refs.get(second)).toEqual([
      { kind: 'branch', name: 'main', current: true },
      { kind: 'remote', name: 'origin/main' },
    ])
    expect(refs.get(first)).toHaveLength(2)
    expect(refs.get(first)).toEqual(expect.arrayContaining([
      { kind: 'tag', name: 'v1' },
      { kind: 'branch', name: 'feat/旧' },
    ]))

    git(cwd, ['switch', '-q', '--detach'])
    expect((await byHash()).get(second)).toEqual(expect.arrayContaining([
      { kind: 'head', name: 'HEAD', current: true },
      { kind: 'branch', name: 'main' },
    ]))
  }, 30_000)

  it('git.diffStat 分别统计暂存与未暂存，覆盖重命名、二进制和未跟踪文件', async () => {
    const cwd = makeRepo()
    type Stats = WorkspaceMethods['git.diffStat']['result']
    const sorted = ({ staged, unstaged }: Stats): Stats => {
      const by = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : 1)
      return { staged: [...staged].sort(by), unstaged: [...unstaged].sort(by) }
    }
    write(cwd, 'new.txt', '1\n2\n')
    git(cwd, ['add', '.'])
    // 空仓库没有 HEAD，暂存的内容仍应计为新增。
    expect(await call<Stats>('git.diffStat', { cwd })).toEqual({
      staged: [{ path: 'new.txt', added: 2, removed: 0 }], unstaged: [],
    })

    write(cwd, '.gitignore', 'ignored.log\n')
    write(cwd, 'both.txt', 'a\nb\nc\n')
    write(cwd, 'old.txt', '1\n2\n3\n4\n5\n6\n')
    write(cwd, 'logo.bin', Buffer.from([0, 1, 2]))
    commitAll(cwd, 'init')

    write(cwd, 'both.txt', 'a\nB\nc\n')
    git(cwd, ['mv', 'old.txt', '重命名 后.txt'])
    fs.appendFileSync(path.join(cwd, '重命名 后.txt'), '7\n')
    write(cwd, 'logo.bin', Buffer.from([0, 9, 9, 9]))
    git(cwd, ['add', '.'])
    write(cwd, 'both.txt', 'a\nB\nc\nd\ne\n')
    fs.mkdirSync(path.join(cwd, 'sub dir'))
    write(cwd, 'sub dir/未跟踪.txt', 'x\ny')
    write(cwd, 'raw.bin', Buffer.from([1, 0, 1]))
    write(cwd, 'huge.txt', 'x\n'.repeat(600 * 1024))
    write(cwd, 'ignored.log', 'x\n')

    expect(sorted(await call<Stats>('git.diffStat', { cwd: path.join(cwd, 'sub dir') }))).toEqual({
      staged: [
        { path: 'both.txt', added: 1, removed: 1 },
        { path: 'logo.bin', added: null, removed: null },
        { path: '重命名 后.txt', added: 1, removed: 0 },
      ],
      unstaged: [
        { path: 'both.txt', added: 2, removed: 0 },
        { path: 'raw.bin', added: null, removed: null },
        { path: 'sub dir/未跟踪.txt', added: 2, removed: 0 },
      ],
    })
  }, 30_000)

  it('git.diff：工作区、暂存、commit、未跟踪文件', async () => {
    const dir = makeRepo()
    write(dir, 'a.txt', 'a\nb\nc\n')
    const first = commitAll(dir, 'init')
    write(dir, 'a.txt', 'a\nB\nc\n')

    const work = await call<{ diff: string; truncated: boolean }>('git.diff', {
      cwd: dir,
      path: path.join(dir, 'a.txt'),
    })
    expect(work.diff).toContain('-b')
    expect(work.diff).toContain('+B')
    expect(work.truncated).toBe(false)

    const stagedEmpty = await call<{ diff: string }>('git.diff', { cwd: dir, staged: true })
    expect(stagedEmpty.diff).toBe('')

    git(dir, ['add', 'a.txt'])
    const staged = await call<{ diff: string }>('git.diff', {
      cwd: dir,
      staged: true,
      contextLines: 0,
      path: 'a.txt',
    })
    expect(staged.diff).toContain('+B')

    write(dir, 'a.txt', 'a\ncurrent\nc\n')
    const index = await call<{ content: string }>('git.show', { cwd: dir, path: 'a.txt', ref: ':0' })
    expect(index.content).toBe('a\nB\nc\n')
    const unstaged = await call<{ diff: string }>('git.diff', { cwd: dir, path: 'a.txt' })
    expect(unstaged.diff).toContain('-B\n+current')
    const fromHead = await call<{ diff: string }>('git.diff', { cwd: dir, path: 'a.txt', fromHead: true })
    expect(fromHead.diff).toContain('-b\n+current')

    const commitDiff = await call<{ diff: string }>('git.diff', {
      cwd: dir,
      commit: first,
      path: 'a.txt',
    })
    expect(commitDiff.diff).toContain('+a')

    write(dir, 'fresh file.txt', 'new line\n')
    const untracked = await call<{ diff: string; truncated: boolean }>('git.diff', {
      cwd: dir,
      path: path.join(dir, 'fresh file.txt'),
    })
    expect(untracked.diff).toContain('+new line')
    expect(untracked.truncated).toBe(false)

    for (const name of ['-', '--stat']) {
      write(dir, name, 'dash file\n')
      const { diff } = await call<{ diff: string }>('git.diff', { cwd: dir, path: name })
      expect(diff).toContain('+dash file')
    }
  }, 30_000)

  it('没有首个提交的仓库也可对比已暂存的新文件与空基线', async () => {
    const cwd = makeRepo()
    write(cwd, 'first.txt', 'first\n')
    git(cwd, ['add', 'first.txt'])
    const { diff } = await call<{ diff: string }>('git.diff', { cwd, path: 'first.txt', fromHead: true })
    expect(diff).toContain('+first')
  })

  it('git.show：正文、对象不存在、二进制', async () => {
    const dir = makeRepo()
    write(dir, 'a.txt', 'hello\n')
    commitAll(dir, 'init')

    expect(await call('git.show', { cwd: dir, path: path.join(dir, 'a.txt') })).toEqual({
      content: 'hello\n',
      binary: false,
      exists: true,
    })
    expect(await call('git.show', { cwd: dir, path: 'nope.txt' })).toEqual({
      content: '',
      binary: false,
      exists: false,
    })
    expect(await call('git.show', { cwd: dir, path: 'a.txt', ref: 'nosuchref' })).toEqual({
      content: '',
      binary: false,
      exists: false,
    })

    write(dir, 'bin.dat', Buffer.from([0, 1, 2, 255]))
    commitAll(dir, 'binary')
    expect(await call('git.show', { cwd: dir, path: 'bin.dat', ref: 'HEAD' })).toEqual({
      content: '',
      binary: true,
      exists: true,
    })
  }, 30_000)

  it('git.show 不把超出读取上限的旧文件当作完整内容交给差异视图', async () => {
    const cwd = makeRepo()
    write(cwd, 'large.txt', 'x'.repeat(2 * 1024 * 1024 + 1))
    commitAll(cwd, 'large')
    await expect(call('git.show', { cwd, path: 'large.txt' })).rejects.toMatchObject({ code: 'too_large' })
  }, 30_000)

  it.skipIf(process.platform === 'win32')('仓库名末尾的空格不能把操作转到相邻仓库', async () => {
    const parent = tempDir('qn-git-space-')
    const sibling = path.join(parent, 'app')
    const cwd = sibling + ' '
    for (const dir of [sibling, cwd]) {
      fs.mkdirSync(dir)
      git(dir, ['init', '-q', '-b', 'main'])
      write(dir, 'a.txt', 'new')
    }
    await call('git.stage', { cwd, paths: ['a.txt'] })
    expect(git(sibling, ['ls-files'])).toBe('')
    expect(git(cwd, ['ls-files'])).toBe('a.txt\n')
  })

  it('路径列表在文件名中间截断时停止清理', async () => {
    const cwd = makeRepo()
    write(cwd, 'long', 'keep')
    write(cwd, 'longer', 'selected')
    const run = gitRunner.runGit
    const spy = vi.spyOn(gitRunner, 'runGit').mockImplementation((dir, args, options) =>
      run(dir, args, args[0] === 'status' ? { ...options, maxStdout: '? long'.length } : options))
    try {
      await expect(call('git.discard', { cwd, paths: ['longer'], includeUntracked: true }))
        .rejects.toMatchObject({ code: 'too_large' })
      expect(read(cwd, 'long')).toBe('keep')
      expect(read(cwd, 'longer')).toBe('selected')
    } finally {
      spy.mockRestore()
    }
  })

  it('带方括号的文件名只影响选中的路径，不匹配相邻文件', async () => {
    const cwd = makeRepo()
    const selected = '[id].txt'
    const params = { cwd, paths: [selected] }
    write(cwd, selected, 'base\n')
    write(cwd, 'i.txt', 'base\n')
    commitAll(cwd, 'init')
    write(cwd, selected, 'selected\n')
    write(cwd, 'i.txt', 'other\n')

    const { diff } = await call<{ diff: string }>('git.diff', { cwd, path: selected })
    expect(diff).toContain('+selected')
    expect(diff).not.toContain('+other')
    await call('git.stage', params)
    expect(git(cwd, ['diff', '--cached', '--name-only', '-z'])).toBe(selected + '\0')
    git(cwd, ['add', 'i.txt'])
    await call('git.unstage', params)
    expect(git(cwd, ['diff', '--cached', '--name-only', '-z'])).toBe('i.txt\0')
    await call('git.discard', params)
    expect(read(cwd, selected)).toBe('base\n')
    expect(read(cwd, 'i.txt')).toBe('other\n')
  }, 30_000)

  it('清理带方括号的未跟踪文件时保留相邻文件', async () => {
    const cwd = makeRepo()
    write(cwd, '[id].txt', 'selected')
    write(cwd, 'i.txt', 'other')
    await call('git.discard', { cwd, paths: ['[id].txt'], includeUntracked: true })
    expect(fs.existsSync(path.join(cwd, '[id].txt'))).toBe(false)
    expect(read(cwd, 'i.txt')).toBe('other')
  }, 30_000)

  it('取消暂存时恢复删除和重命名的旧路径，不改工作区', async () => {
    const cwd = makeRepo()
    write(cwd, 'deleted.txt', 'deleted')
    write(cwd, 'old.txt', 'renamed')
    commitAll(cwd, 'init')
    git(cwd, ['rm', 'deleted.txt'])
    git(cwd, ['mv', 'old.txt', 'new.txt'])
    await call('git.unstage', { cwd, paths: ['deleted.txt'] })
    expect(git(cwd, ['ls-files', '--', 'deleted.txt'])).toBe('deleted.txt\n')
    await call('git.unstage', { cwd, paths: ['old.txt', 'new.txt'] })
    expect(git(cwd, ['diff', '--cached', '--name-only'])).toBe('')
    expect(fs.existsSync(path.join(cwd, 'deleted.txt'))).toBe(false)
    expect(fs.existsSync(path.join(cwd, 'old.txt'))).toBe(false)
    expect(read(cwd, 'new.txt')).toBe('renamed')
  }, 30_000)

  it.skipIf(process.platform === 'win32')('POSIX 文件名中的反斜杠不会误操作同名子目录文件', async () => {
    const cwd = makeRepo()
    fs.mkdirSync(path.join(cwd, 'sub'))
    write(cwd, 'sub/file', 'nested')
    write(cwd, 'sub\\file', 'literal')
    const paths = ['sub\\file']
    await call('git.stage', { cwd, paths })
    expect(git(cwd, ['ls-files', '-z'])).toBe('sub\\file\0')
    await call('git.unstage', { cwd, paths })
    await call('git.discard', { cwd, paths, includeUntracked: true, source: 'index' })
    expect(fs.existsSync(path.join(cwd, 'sub\\file'))).toBe(false)
    expect(read(cwd, 'sub/file')).toBe('nested')
  }, 30_000)

  it('从暂存区放弃仅撤销未暂存修改，未指定来源仍按 HEAD 恢复', async () => {
    const cwd = makeRepo()
    write(cwd, 'both', 'base')
    commitAll(cwd, 'init')
    write(cwd, 'both', 'staged')
    write(cwd, 'added', 'new')
    git(cwd, ['add', '.'])
    write(cwd, 'both', 'work')
    write(cwd, 'added', 'more')
    expect((await call<GitStatusResult>('git.status', { cwd })).supportsDiscardUnstaged).toBe(true)
    await call('git.discard', { cwd, paths: ['both', 'added'], source: 'index' })
    expect(read(cwd, 'both')).toBe('staged')
    expect(read(cwd, 'added')).toBe('new')
    expect(git(cwd, ['diff'])).toBe('')
    await call('git.discard', { cwd, paths: ['both'] })
    expect(read(cwd, 'both')).toBe('base')
    expect(git(cwd, ['show', ':both'])).toBe('staged')
  }, 30_000)

  it('git.unstage / git.discard（含空仓库与 includeUntracked）', async () => {
    const dir = makeRepo()
    write(dir, 'a.txt', 'v1\n')
    commitAll(dir, 'init')
    write(dir, 'a.txt', 'v2\n')
    git(dir, ['add', 'a.txt'])

    await call('git.unstage', { cwd: dir, paths: ['a.txt'] })
    let status = await call<GitStatusResult>('git.status', { cwd: dir })
    expect(status.files[0]).toMatchObject({ path: 'a.txt', index: '.', worktree: 'M' })

    write(dir, 'junk.txt', 'junk\n')
    await call('git.discard', { cwd: dir, paths: ['a.txt', 'junk.txt'] })
    expect(read(dir, 'a.txt')).toBe('v1\n')
    expect(fs.existsSync(path.join(dir, 'junk.txt'))).toBe(true)

    await call('git.discard', { cwd: dir, paths: ['junk.txt'], includeUntracked: true })
    expect(fs.existsSync(path.join(dir, 'junk.txt'))).toBe(false)

    const fresh = makeRepo()
    write(fresh, 'new.txt', 'n\n')
    git(fresh, ['add', 'new.txt'])
    await call('git.unstage', { cwd: fresh, paths: ['new.txt'] })
    status = await call<GitStatusResult>('git.status', { cwd: fresh })
    expect(status.files[0]).toMatchObject({ path: 'new.txt', index: '?' })
  }, 30_000)

  it('git.branches / git.switch / fetch / push / pull / --track', async () => {
    const dir = makeRepo()
    write(dir, 'a.txt', 'a\n')
    commitAll(dir, 'init')

    const branches = await call<{
      current: string | null
      local: Array<{ name: string; upstream?: string }>
      remote: Array<{ name: string }>
    }>('git.branches', { cwd: dir })
    expect(branches.current).toBe('main')
    expect(branches.local.map((item) => item.name)).toContain('main')
    expect(branches.local[0]?.upstream).toBeUndefined()

    await call('git.switch', { cwd: dir, branch: 'feature', create: true })
    expect((await call<GitStatusResult>('git.status', { cwd: dir })).branch).toBe('feature')
    expect((await call<{ current: string | null }>('git.branches', { cwd: dir })).current).toBe(
      'feature',
    )
    await call('git.switch', { cwd: dir, branch: 'main' })
    expect((await call<GitStatusResult>('git.status', { cwd: dir })).branch).toBe('main')

    const bare = tempDir('qn-git-bare-')
    git(bare, ['init', '-q', '--bare', '-b', 'main'])
    git(dir, ['remote', 'add', 'origin', bare])
    const pushed = await call<{ output: string }>('git.push', {
      cwd: dir,
      remote: 'origin',
      branch: 'main',
      setUpstream: true,
    })
    expect(typeof pushed.output).toBe('string')
    await call<{ output: string }>('git.fetch', { cwd: dir, remote: 'origin' })
    const afterFetch = await call<{
      local: Array<{ name: string; upstream?: string }>
      remote: Array<{ name: string }>
    }>('git.branches', { cwd: dir })
    expect(afterFetch.remote.map((item) => item.name)).toContain('origin/main')
    expect(afterFetch.local.find((item) => item.name === 'main')?.upstream).toBe('origin/main')
    await call<{ output: string }>('git.pull', { cwd: dir, remote: 'origin', branch: 'main' })

    git(dir, ['branch', 'topic'])
    await call('git.push', { cwd: dir, remote: 'origin', branch: 'topic' })
    await call('git.fetch', { cwd: dir, remote: 'origin' })
    git(dir, ['branch', '-D', 'topic'])
    await call('git.switch', { cwd: dir, branch: 'origin/topic' })
    expect((await call<GitStatusResult>('git.status', { cwd: dir })).branch).toBe('topic')
  }, 30_000)

  it('非仓库目录 → not_repo；空 message → params', async () => {
    const plain = tempDir('qn-git-plain-')
    await expect(call('git.status', { cwd: plain })).rejects.toMatchObject({ code: 'not_repo' })
    const dir = makeRepo()
    await expect(call('git.commit', { cwd: dir, message: '' })).rejects.toMatchObject({
      code: 'params',
    })
  }, 30_000)

  it.skipIf(process.platform !== 'win32')(
    'Windows 本机验收：中文名不转义、autocrlf=true 不整文件改动、混用斜杠/大小写/长路径',
    async () => {
      const dir = makeRepo()
      git(dir, ['config', 'core.autocrlf', 'true'])
      const chinese = '中文 文件.txt'
      write(dir, 'CaseFile.txt', Buffer.from('one\r\ntwo\r\nthree\r\n'))
      write(dir, chinese, Buffer.from('a\r\nb\r\n'))
      commitAll(dir, 'init')
      write(dir, 'CaseFile.txt', Buffer.from('one\r\nTWO\r\nthree\r\n'))
      write(dir, chinese, Buffer.from('a\r\nB\r\n'))

      const status = await call<GitStatusResult>('git.status', { cwd: dir })
      expect(status.files.map((item) => item.path)).toContain(chinese)
      expect(status.files.map((item) => item.path)).toContain('CaseFile.txt')

      // cwd 混用正斜杠并改变大小写，仍能定位同一个仓库。
      const mixedCwd = dir.replace(/\\/g, '/').toUpperCase()
      const mixedStatus = await call<GitStatusResult>('git.status', { cwd: mixedCwd })
      expect(mixedStatus.files).toHaveLength(status.files.length)

      // 文件名大小写不同由根相对路径归一修正，git pathspec 不会静默匹配不到。
      const diff = await call<{ diff: string; truncated: boolean }>('git.diff', {
        cwd: dir,
        path: path.join(dir, 'casefile.txt').replace(/\\/g, '/'),
      })
      expect(diff.diff).toContain('-two')
      expect(diff.diff).toContain('+TWO')
      expect(diff.diff).not.toContain('+one')
      expect(diff.truncated).toBe(false)

      const chineseDiff = await call<{ diff: string }>('git.diff', {
        cwd: dir,
        path: path.join(dir, chinese),
      })
      expect(chineseDiff.diff).toContain(chinese)
      expect(chineseDiff.diff).not.toContain('\\344')

      // \\?\ 长路径前缀的 cwd 也能跑 git 命令。
      const longCwd = `\\\\?\\${path.resolve(dir)}`
      const longStatus = await call<GitStatusResult>('git.status', { cwd: longCwd })
      expect(longStatus.root.replace(/\\/g, '/').toLowerCase()).toBe(
        path.resolve(dir).replace(/\\/g, '/').toLowerCase(),
      )
    },
    60_000,
  )

  it.skipIf(process.platform !== 'win32')('旧 SSH 项目的 SFTP 盘符路径可查看和暂存改动', async () => {
    const dir = makeRepo()
    const cwd = `/${dir.replace(/\\/g, '/')}`
    const name = '中文 文件.txt'
    const file = `${cwd}/${name}`
    write(dir, name, '新文件\n')

    const status = await call<GitStatusResult>('git.status', { cwd })
    expect(status.files).toMatchObject([{ path: name, index: '?' }])
    const diff = await call<{ diff: string }>('git.diff', { cwd, path: file })
    expect(diff.diff).toContain('+新文件')

    await call('git.stage', { cwd, paths: [file] })
    const staged = await call<GitStatusResult>('git.status', { cwd })
    expect(staged.files).toMatchObject([{ path: name, index: 'A' }])
  }, 30_000)

  it.skipIf(process.platform !== 'win32')('过长的 Git 工作目录返回错误且后续请求仍可执行', async () => {
    const dir = makeRepo()
    const deep = path.join(dir, 'a'.repeat(140), 'b'.repeat(140))
    fs.mkdirSync(deep, { recursive: true })

    await expect(call('git.status', { cwd: deep })).rejects.toMatchObject({
      code: 'git_failed',
      message: expect.stringContaining('路径过长'),
    })
    await expect(call('git.status', { cwd: dir })).resolves.toMatchObject({ branch: 'main' })
  }, 30_000)
})
