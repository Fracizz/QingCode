import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { BranchPullStatus, LandedStatus } from '@qn/protocol'
import { githubRepo, PullReader } from './pullRequests'
import { runGit } from './run'

const hash = /^[a-f0-9]{40,64}$/
const prefix = 'refs/remotes/origin/'

export function supportsMergeTree(version: string): boolean {
  const [, major, minor] = /git version (\d+)\.(\d+)/.exec(version) ?? []
  return Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 38)
}

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  const out = await runGit(cwd, ['--no-optional-locks', ...args], {
    readOnly: true, timeoutMs: 6000, env: { ...env, GIT_NO_LAZY_FETCH: '1' },
  })
  if (out.truncated) throw new Error('Truncated Git output')
  return out.stdout.trimEnd()
}

/** 比较结果只与两个提交有关。工作区和分支名每次重新读取。 */
export class LandedReader {
  private readonly pending = new Map<string, Promise<number>>()
  private readonly reading = new Map<string, Promise<LandedStatus | null>>()
  private readonly queue: Array<() => void> = []
  private active = 0
  private modern?: boolean
  private readonly checking = new Map<string, Promise<BranchPullStatus | null>>()
  private readonly pulls = new PullReader()
  private readonly logs = new Map<string, Promise<string>>()

  async pullDetails(cwd: string, failureFor: unknown) {
    const status = await this.once(this.checking, cwd, () => this.inspectPull(cwd))
    const pr = status?.pull?.pr
    if (!pr || status?.pull?.error || pr.ci !== 'failed' || failureFor !== pr.url) return { status }
    const task = this.logs.get(pr.url)
    if (task) return { status, failureLog: await task }
    if (this.logs.size >= 3) return { status }
    const log = this.pulls.failure(pr).finally(() => this.logs.delete(pr.url))
    this.logs.set(pr.url, log)
    return { status, failureLog: await log }
  }

  constructor(private readonly stateDir: string, modern?: boolean) {
    this.modern = modern
  }

  read(cwd: string, targetRef: string): Promise<LandedStatus | null> {
    return this.once(this.reading, JSON.stringify([cwd, targetRef]), () => this.inspect(cwd, targetRef))
  }

  private once<T>(pending: Map<string, Promise<T | null>>, key: string, inspect: () => Promise<T | null>) {
    const running = pending.get(key)
    if (running) return running
    if (this.queue.length >= 100) return Promise.resolve(null)
    const task = this.limited(inspect).catch(() => null).finally(() => pending.delete(key))
    pending.set(key, task)
    return task
  }

  private async limited<T>(inspect: () => Promise<T>) {
    if (this.active >= 3) await new Promise<void>((resolve) => this.queue.push(resolve))
    else this.active++
    try {
      return await inspect()
    } finally {
      const next = this.queue.shift()
      if (next) next()
      else this.active--
    }
  }

  /** 常驻的 PR 入口只读取仓库来源、当前分支和提交，不扫描工作区或比较提交。 */
  private async inspectPull(cwd: string): Promise<BranchPullStatus | null> {
    const repo = githubRepo(await git(cwd, ['config', '--get', 'remote.origin.url']))
    if (!repo) return null
    const [dir, commonDir, head, name] = (await git(cwd, [
      'rev-parse', '--git-dir', '--git-common-dir', 'HEAD', '--symbolic-full-name', 'HEAD',
    ])).split('\n')
    if (!dir || !commonDir || !head || !hash.test(head) || !name?.startsWith('refs/heads/')) return null
    const branch = name.slice('refs/heads/'.length)
    const refs = await git(cwd, ['for-each-ref', '--format=%(refname) %(symref)',
      prefix + 'HEAD', prefix + 'main', prefix + 'master'])
    const rows = refs.split('\n').map((row) => row.split(' '))
    const ref = ['HEAD', 'main', 'master'].map((key) => rows.find(([r]) => r === prefix + key)).find(Boolean)
    if (!ref || (ref[1] || ref[0]) === prefix + branch) return null
    const pull = await this.pulls.read(cwd, repo, branch, head)
    return { branch, linked: path.resolve(cwd, dir) !== path.resolve(cwd, commonDir), pull }
  }

  private async inspect(cwd: string, base: string): Promise<LandedStatus | null> {
    if (!/^refs\/(heads|remotes)\//.test(base) || /[\s*?\[\\]/.test(base)) return null
    const refs = await git(cwd, ['for-each-ref', '--format=%(refname) %(objectname)', base])
    const ref = refs.split('\n').map((row) => row.split(' ')).find(([name]) => name === base)
    if (!ref?.[1] || !hash.test(ref[1])) return null
    // Git 2.31 之前没有 --path-format，相对目录均以命令工作目录为基准。
    const [dir, commonDir] = (await git(cwd, ['rev-parse', '--git-dir', '--git-common-dir'])).split('\n')
    if (!dir || !commonDir) return null
    const common = path.resolve(cwd, commonDir)
    const rowsStatus = (await git(cwd, ['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--untracked-files=normal'])).split('\n')
    const head = rowsStatus.find((line) => line.startsWith('# branch.oid '))?.slice(13)
    if (!head || !hash.test(head)) return null
    const name = rowsStatus.find((line) => line.startsWith('# branch.head '))?.slice(14)
    if (base === 'refs/heads/' + name) return null
    const dirty = rowsStatus.some((line) => !line.startsWith('# '))
    const updatedAt = await fs.stat(path.join(common, base)).then((stat) => stat.mtimeMs, () =>
      fs.stat(path.join(common, 'logs', base)).then((stat) => stat.mtimeMs, () => undefined))
    const count = dirty ? 0 : await this.distance(cwd, common, head, ref[1])
    return { state: dirty ? 'dirty' : count ? 'ahead' : 'landed', count, linked: path.resolve(cwd, dir) !== common,
      branch: !name || name === '(detached)' ? head.slice(0, 10) : name, base: base.replace(/^refs\/(heads|remotes)\//, ''),
      remote: base.startsWith('refs/remotes/'),
      ...(updatedAt ? { updatedAt } : {}) }
  }

  private distance(cwd: string, common: string, head: string, base: string): Promise<number> {
    if (head === base) return Promise.resolve(0)
    const key = head + '-' + base
    const running = this.pending.get(key)
    if (running) return running
    const task = this.compare(cwd, common, head, base, key).finally(() => this.pending.delete(key))
    this.pending.set(key, task)
    return task
  }

  private async compare(cwd: string, common: string, head: string, base: string, key: string): Promise<number> {
    this.modern ??= supportsMergeTree(await git(cwd, ['--version']))
    const cache = path.join(this.stateDir, 'landed', (this.modern ? 'merge-' : 'ancestor-') + key)
    const stored = await fs.readFile(cache, 'utf8').catch(() => '')
    if (/^\d+$/.test(stored)) return Number(stored)
    // rev-list 同时判断祖先关系和统计未进入主干的提交数。
    let count = Number(await git(cwd, ['rev-list', '--count', base + '..' + head]))
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid distance')
    if (count && this.modern) {
      try {
        // 只在变更规模可控时尝试识别 squash/rebase，不确定时保留未合入。
        const names = await git(cwd, ['diff', '--no-ext-diff', '--no-renames', '--name-only', base + '...' + head])
        if (names.split('\n').length <= 1000 && await this.noChange(cwd, common, head, base)) count = 0
      } catch {
        return count
      }
    }
    const tmp = cache + '.' + randomUUID()
    try {
      await fs.mkdir(path.dirname(cache), { recursive: true, mode: 0o700 })
      await fs.writeFile(tmp, String(count), { mode: 0o600 })
      await fs.rename(tmp, cache)
    } catch {
      await fs.rm(tmp, { force: true }).catch(() => undefined)
    }
    return count
  }

  private async noChange(cwd: string, common: string, head: string, base: string) {
    const tree = await git(cwd, ['rev-parse', base + '^{tree}'])
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'qn-landed-'))
    try {
      const result = await runGit(cwd, ['--no-optional-locks', 'merge-tree', '--write-tree', base, head], {
        readOnly: true, okCodes: [1], timeoutMs: 6000, env: {
          GIT_OBJECT_DIRECTORY: scratch, GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(common, 'objects'), GIT_NO_LAZY_FETCH: '1',
        },
      })
      return result.code === 0 && result.stdout.trim() === tree
    } finally {
      await fs.rm(scratch, { recursive: true, force: true })
    }
  }
}
