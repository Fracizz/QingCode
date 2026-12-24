import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  HANDOFF_CHUNK_BYTES, HANDOFF_MAX_BYTES, isProjectCredentialFile,
  type GitHandoffPackage, type ManagedGitWorktree,
} from '@qn/protocol'
import { WorkspaceError, type WorkspaceContext, type WorkspaceHandlers } from '../registry'
import { gitRoot, runGit } from './run'

const HANDOFF_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
/** 目标上报的历史深度：两边进度不同时，靠较早的共同提交衔接。 */
const HISTORY_LIMIT = 5000
/** 作为增量起点的共同提交数量，受 Windows 命令行长度限制。 */
const COMMON_LIMIT = 200
const STALE_MS = 24 * 60 * 60_000
const STEP_TIMEOUT_MS = 50_000
// 临时提交只用来搬运工作区，不进入任何分支，不使用用户身份。
const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: 'QingCode', GIT_AUTHOR_EMAIL: 'handoff@qingcode.invalid',
  GIT_COMMITTER_NAME: 'QingCode', GIT_COMMITTER_EMAIL: 'handoff@qingcode.invalid',
}

type Params = Record<string, unknown>

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === 'ENOENT'

function readCwd(params: Params): string {
  if (typeof params.cwd !== 'string' || !path.isAbsolute(params.cwd) || params.cwd.includes('\0')) {
    throw new WorkspaceError('params', '需要项目的绝对路径')
  }
  return params.cwd
}

function readId(params: Params): string {
  if (typeof params.id !== 'string' || !HANDOFF_ID.test(params.id)) throw new WorkspaceError('params', '迁移标识无效')
  return params.id
}

function readOffset(params: Params): number {
  const { offset } = params
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > HANDOFF_MAX_BYTES) {
    throw new WorkspaceError('params', '迁移数据位置无效')
  }
  return offset
}

function readObjectId(value: unknown): string {
  if (typeof value !== 'string' || !OBJECT_ID.test(value)) throw new WorkspaceError('params', 'Git 提交标识无效')
  return value
}

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/**
 * 找出要搬运的改动里不能带走的部分：Agent 凭据（适配规范 R1）和未登记的嵌套仓库。
 * 同时核对总量，避免把误放的大文件写进对象库。
 */
async function inspectChanges(root: string): Promise<string[]> {
  const listed = await runGit(root, ['ls-files', '-z', '--modified', '--others', '--exclude-standard'], { readOnly: true })
  if (listed.truncated) throw new WorkspaceError('too_large', '未提交的文件过多，请先提交或清理后再迁移')
  const skipped: string[] = []
  let total = 0
  for (const name of new Set(listed.stdout.split('\0').filter(Boolean))) {
    if (name.endsWith('/') || isProjectCredentialFile(path.posix.basename(name))) {
      skipped.push(name)
      continue
    }
    const stat = await fs.lstat(path.join(root, name)).catch((error: unknown) => {
      if (missing(error)) return null
      throw error
    })
    if (stat?.isFile()) total += stat.size
    if (total > HANDOFF_MAX_BYTES) throw new WorkspaceError('too_large', '未提交的改动超过 200 MB，请先提交或清理后再迁移')
  }
  return skipped
}

/** 用临时索引把工作区写成一个提交，不动用户的索引、分支和文件。 */
async function snapshot(root: string, head: string, skipped: readonly string[], indexFile: string): Promise<string> {
  const index = (await runGit(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], { readOnly: true })).stdout.trim()
  await fs.rm(indexFile, { force: true })
  // 沿用现有索引的文件状态缓存，大仓库不必重新读取全部文件。
  await fs.copyFile(index, indexFile).catch((error: unknown) => { if (!missing(error)) throw error })
  const env = { GIT_INDEX_FILE: indexFile }
  try {
    await runGit(root, ['add', '--all', '--', '.', ...skipped.map((name) => `:(top,exclude,literal)${name.replace(/\/$/, '')}`)],
      { env, timeoutMs: STEP_TIMEOUT_MS })
    const tree = (await runGit(root, ['write-tree'], { env })).stdout.trim()
    return (await runGit(root, ['commit-tree', tree, '-p', head, '-m', 'QingCode handoff'], { env: SNAPSHOT_IDENTITY })).stdout.trim()
  } finally {
    await fs.rm(indexFile, { force: true })
    await fs.rm(`${indexFile}.lock`, { force: true })
  }
}

/** 在两台目标机之间搬运同一仓库的未推送提交和未提交改动。源仓库的分支、索引和文件保持不变。 */
export function createHandoffHandlers(stateDir: string, worktrees: WorkspaceHandlers): WorkspaceHandlers {
  const directory = path.join(stateDir, 'handoffs')
  const file = (id: string, kind: 'out' | 'in' | 'index' | 'done') => path.join(directory, `${id}.${kind}`)
  const refOf = (id: string) => `refs/qn/handoff/${id}`
  const running = new Set<string>()

  async function exclusive<T>(id: string, action: () => Promise<T>): Promise<T> {
    if (running.has(id)) throw new WorkspaceError('conflict', '这次迁移仍在处理，请稍后重试')
    running.add(id)
    try { return await action() } finally { running.delete(id) }
  }

  /** 客户端中途断开会留下数据包，下次迁移时清掉一天前的。 */
  async function prepare(): Promise<void> {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    for (const name of await fs.readdir(directory)) {
      const target = path.join(directory, name)
      const stat = await fs.stat(target).catch(() => null)
      if (stat && Date.now() - stat.mtimeMs > STALE_MS) await fs.rm(target, { force: true })
    }
  }

  async function discardWorktree(root: string, worktree: ManagedGitWorktree, ctx: WorkspaceContext): Promise<void> {
    try {
      await runGit(root, ['worktree', 'remove', '--force', '--', worktree.cwd])
      await runGit(root, ['branch', '-D', '--', worktree.branch])
      await worktrees['git.worktree.remove']!({ cwd: root, id: worktree.id }, ctx)
    } catch (error) {
      ctx.log(`清理未完成的迁移工作区失败: ${error instanceof Error ? error.message : String(error)}`) // i18n-ignore: 仅进日志
    }
  }

  return {
    'git.handoff.refs': async (params) => {
      const root = await gitRoot(readCwd(params))
      const { stdout } = await runGit(root,
        ['rev-list', `--max-count=${HISTORY_LIMIT}`, '--date-order', 'HEAD', '--branches', '--remotes'], { readOnly: true })
      return { commits: stdout.split(/\s+/).filter(Boolean) }
    },

    'git.handoff.export': async (params): Promise<GitHandoffPackage> => {
      const cwd = readCwd(params)
      const id = readId(params)
      if (!Array.isArray(params.have) || params.have.length > HISTORY_LIMIT) throw new WorkspaceError('params', 'Git 提交标识无效')
      const have = params.have.map(readObjectId)
      return exclusive(id, async () => {
        const root = await gitRoot(cwd)
        const head = (await runGit(root, ['rev-parse', '--verify', 'HEAD^{commit}'], { readOnly: true })).stdout.trim()
        const unmerged = await runGit(root, ['ls-files', '--unmerged', '-z'], { readOnly: true })
        if (unmerged.stdout) throw new WorkspaceError('conflict', '仓库有未解决的合并冲突，请先处理再迁移')
        const checked = await runGit(root, ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
          { readOnly: true, input: `${have.join('\n')}\n`, env: { GIT_NO_LAZY_FETCH: '1' } })
        const common = checked.stdout.split('\n').filter((line) => line.endsWith(' commit')).map((line) => line.split(' ')[0]!)
        if (!common.length) throw new WorkspaceError('conflict', '两边的仓库没有共同提交，请先在目标项目拉取代码')

        await prepare()
        const skipped = await inspectChanges(root)
        const commit = await snapshot(root, head, skipped, file(id, 'index'))
        const branch = (await runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { readOnly: true, okCodes: [0, 1] })).stdout.trim()
        const tree = await runGit(root, ['diff', '--quiet', head, commit], { readOnly: true, okCodes: [0, 1] })
        // bundle 只能打包有名字的引用，打包后立即删除。
        await runGit(root, ['update-ref', refOf(id), commit])
        try {
          await runGit(root, ['bundle', 'create', '--quiet', file(id, 'out'), refOf(id), '--not', ...common.slice(0, COMMON_LIMIT)],
            { timeoutMs: STEP_TIMEOUT_MS })
        } finally {
          await runGit(root, ['update-ref', '-d', refOf(id)])
        }
        const { size } = await fs.stat(file(id, 'out'))
        if (size > HANDOFF_MAX_BYTES) {
          await fs.rm(file(id, 'out'), { force: true })
          throw new WorkspaceError('too_large', '需要迁移的代码超过 200 MB，请先推送并在目标项目拉取')
        }
        return { size, sha256: await sha256(file(id, 'out')), head, snapshot: commit, branch: branch || null, dirty: tree.code === 1, skipped }
      })
    },

    'git.handoff.read': async (params) => {
      const id = readId(params)
      const offset = readOffset(params)
      const handle = await fs.open(file(id, 'out'), 'r').catch((error: unknown) => {
        throw missing(error) ? new WorkspaceError('not_found', '迁移数据已失效，请重新迁移') : error
      })
      try {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(HANDOFF_CHUNK_BYTES), 0, HANDOFF_CHUNK_BYTES, offset)
        return { content: buffer.subarray(0, bytesRead).toString('base64'), length: bytesRead }
      } finally {
        await handle.close()
      }
    },

    'git.handoff.write': async (params) => {
      const id = readId(params)
      const offset = readOffset(params)
      if (typeof params.content !== 'string') throw new WorkspaceError('params', '迁移数据无效')
      const content = Buffer.from(params.content, 'base64')
      if (!content.length || content.length > HANDOFF_CHUNK_BYTES || offset + content.length > HANDOFF_MAX_BYTES) {
        throw new WorkspaceError('params', '迁移数据无效')
      }
      return exclusive(id, async () => {
        if (offset === 0) await prepare()
        const handle = await fs.open(file(id, 'in'), offset === 0 ? 'w' : 'r+', 0o600).catch((error: unknown) => {
          throw missing(error) ? new WorkspaceError('not_found', '迁移数据已失效，请重新迁移') : error
        })
        try {
          if ((await handle.stat()).size < offset) throw new WorkspaceError('conflict', '迁移数据不连续，请重新迁移')
          await handle.write(content, 0, content.length, offset)
        } finally {
          await handle.close()
        }
        return {}
      })
    },

    'git.handoff.import': async (params, ctx) => {
      const cwd = readCwd(params)
      const id = readId(params)
      const head = readObjectId(params.head)
      const commit = readObjectId(params.snapshot)
      return exclusive(id, async () => {
        const root = await gitRoot(cwd)
        const createWorktree = () => worktrees['git.worktree.create']!({ cwd, id, base: head }, ctx) as Promise<ManagedGitWorktree>
        // 回包丢失后重试：工作区已经交付，不能再覆盖里面的文件。
        const done = await fs.readFile(file(id, 'done'), 'utf8').catch(() => null)
        if (done === head) return createWorktree()

        const digest = await sha256(file(id, 'in')).catch((error: unknown) => {
          throw missing(error) ? new WorkspaceError('not_found', '迁移数据已失效，请重新迁移') : error
        })
        if (digest !== params.sha256) throw new WorkspaceError('conflict', '迁移数据校验失败，请重新迁移')
        await runGit(root, ['-c', 'gc.auto=0', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--',
          file(id, 'in'), `+${refOf(id)}:${refOf(id)}`], { timeoutMs: STEP_TIMEOUT_MS })
        let worktree: ManagedGitWorktree | undefined
        try {
          const fetched = (await runGit(root, ['rev-parse', '--verify', `${refOf(id)}^{commit}`], { readOnly: true })).stdout.trim()
          const parent = (await runGit(root, ['rev-parse', '--verify', `${refOf(id)}^1`], { readOnly: true })).stdout.trim()
          if (fetched !== commit || parent !== head) throw new WorkspaceError('conflict', '迁移数据校验失败，请重新迁移')
          worktree = await createWorktree()
          await runGit(worktree.cwd, ['read-tree', '--reset', '-u', commit], { timeoutMs: STEP_TIMEOUT_MS })
          // 分支停在原提交，搬来的改动显示为未提交。
          await runGit(worktree.cwd, ['reset', '--quiet', '--mixed', head])
          await fs.writeFile(file(id, 'done'), head, { mode: 0o600 })
        } catch (error) {
          if (worktree) await discardWorktree(root, worktree, ctx)
          throw error
        } finally {
          await runGit(root, ['update-ref', '-d', refOf(id)])
        }
        await fs.rm(file(id, 'in'), { force: true })
        // 子目录可能只存在于搬来的改动里，文件就位后重新核对项目目录。
        return createWorktree()
      })
    },

    'git.handoff.drop': async (params) => {
      const id = readId(params)
      await Promise.all([fs.rm(file(id, 'out'), { force: true }), fs.rm(file(id, 'in'), { force: true })])
      return {}
    },
  }
}
