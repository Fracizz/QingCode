import fs from 'node:fs/promises'
import path from 'node:path'
import type { ManagedGitWorktree } from '@qn/protocol'
import { WorkspaceError, type WorkspaceHandlers } from '../registry'
import { gitRoot, runGit } from './run'

type RecordOnDisk = Omit<ManagedGitWorktree, 'projectCwd'> & { commonDir: string; base: string; relativeProject?: string }
const WORKTREE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const exists = (name: string) => fs.access(name).then(() => true, () => false)

/** 只剩空目录说明 git 已删完内容；Windows 上目录仍是其他进程的当前目录时删不掉这层空壳。 */
async function emptyDirectory(name: string): Promise<boolean> {
  const stat = await fs.lstat(name).catch(() => undefined)
  return !!stat?.isDirectory() && !stat.isSymbolicLink() && (await fs.readdir(name)).length === 0
}

async function commonGitDir(cwd: string): Promise<string> {
  const result = await runGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { readOnly: true })
  return fs.realpath(result.stdout.trim())
}

export function createWorktreeService(stateDir: string, busy: () => boolean) {
  const directory = path.join(stateDir, 'worktrees')
  const metadataDir = path.join(stateDir, 'worktree-metadata')
  const writing = new Set<string>()
  const metadata = (id: string) => path.join(metadataDir, `${id}.json`)
  const checkout = (id: string) => path.join(directory, id)
  const branchOf = (id: string) => `qn/${id}`

  const validate = (params: Record<string, unknown>) => {
    if (typeof params.cwd !== 'string' || !path.isAbsolute(params.cwd) || params.cwd.includes('\0')) {
      throw new WorkspaceError('params', '需要项目的绝对路径')
    }
    return params.cwd
  }
  const validateId = (id: unknown): string => {
    if (typeof id !== 'string' || !WORKTREE_ID.test(id)) throw new WorkspaceError('params', '工作区标识无效')
    return id
  }

  async function read(id: string): Promise<RecordOnDisk | null> {
    try {
      const value = JSON.parse(await fs.readFile(metadata(id), 'utf8')) as Partial<RecordOnDisk> | null
      if (value?.id !== id || value.cwd !== checkout(id) || value.branch !== branchOf(id) ||
          typeof value.root !== 'string' || typeof value.commonDir !== 'string' ||
          typeof value.base !== 'string' || !/^[a-f0-9]{40,64}$/.test(value.base)) return null
      const relativeProject = value.relativeProject
      return { id, cwd: value.cwd, root: value.root, branch: value.branch, commonDir: value.commonDir, base: value.base,
        ...(typeof relativeProject === 'string' && !path.isAbsolute(relativeProject) && !relativeProject.split(path.sep).includes('..')
          ? { relativeProject } : {}) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  /** 只接收当前仓库实际登记的 worktree 路径，即使目录被换成链接也不会误删其他目录。 */
  async function matches(record: RecordOnDisk): Promise<boolean> {
    if (!await exists(record.cwd)) return false
    const stat = await fs.lstat(record.cwd)
    return stat.isDirectory() && !stat.isSymbolicLink() && await commonGitDir(record.cwd) === record.commonDir &&
      await fs.realpath(await gitRoot(record.cwd)) === await fs.realpath(record.cwd)
  }

  async function publicRecord({ id, cwd, root, branch, relativeProject }: RecordOnDisk): Promise<ManagedGitWorktree> {
    const result = { id, cwd, root, branch }
    if (!relativeProject) return result
    const projectCwd = path.join(cwd, relativeProject)
    const real = await fs.realpath(projectCwd).catch(() => null)
    if (!real || real !== path.join(await fs.realpath(cwd), relativeProject) || !(await fs.stat(real)).isDirectory()) return result
    return { ...result, projectCwd }
  }
  async function mutate<T>(id: string, action: () => Promise<T>): Promise<T> {
    if (writing.has(id)) throw new WorkspaceError('conflict', '独立工作区正在更新，请稍后重试')
    writing.add(id)
    try { return await action() } finally { writing.delete(id) }
  }

  async function create(params: Record<string, unknown>): Promise<ManagedGitWorktree & { base: string }> {
    const cwd = validate(params)
    const id = validateId(params.id)
    const base = params.base === undefined ? 'HEAD' : params.base
    if (typeof base !== 'string' || !base || base.length > 250 || base.startsWith('-') || base.includes('\0')) {
      throw new WorkspaceError('params', 'Git 基准引用无效')
    }
    return mutate(id, async () => {
      const root = await gitRoot(cwd)
      const commonDir = await commonGitDir(root)
      const old = await read(id)
      if (old && old.commonDir !== commonDir) throw new WorkspaceError('conflict', '工作区标识已用于其他仓库')
      if (old && await matches(old)) return { ...await publicRecord(old), base: old.base }
      const worktree = checkout(id)
      if (await exists(worktree)) throw new WorkspaceError('exists', '独立工作区路径已存在')
      await fs.mkdir(directory, { recursive: true, mode: 0o700 })
      await fs.mkdir(metadataDir, { recursive: true, mode: 0o700 })
      const branch = branchOf(id)
      const commit = old?.base ?? (await runGit(root, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`],
        { readOnly: true })).stdout.trim()
      const relativeProject = path.relative(await fs.realpath(root), await fs.realpath(cwd))
      const record = old ?? { id, root, cwd: worktree, branch, base: commit, commonDir, ...(relativeProject ? { relativeProject } : {}) }
      // Git 执行前登记，客户端重试时沿用同一目录与分支。
      if (!old) {
        const tmp = `${metadata(id)}.tmp`
        await fs.writeFile(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 })
        await fs.rename(tmp, metadata(id))
      }
      const ref = await runGit(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { readOnly: true, okCodes: [0, 1] })
      const args = ref.code === 0 ? ['worktree', 'add', '--', worktree, branch]
        : ['worktree', 'add', '-b', branch, '--', worktree, commit]
      await runGit(root, args, { timeoutMs: 25_000 })
      return { ...await publicRecord(record), base: record.base }
    })
  }

  /** discard：调用方已把需要保留的改动提交到分支，剩下的未跟踪与被忽略文件随工作区一起删除。 */
  async function remove(rawId: unknown, cwd?: string, expectedPath?: string, discard = false) {
    const id = validateId(rawId)
    return mutate(id, async () => {
      const record = await read(id)
      if (!record) return {}
      if (expectedPath !== undefined && expectedPath !== record.cwd) {
        throw new WorkspaceError('permission', '独立工作区路径已变化')
      }
      if (cwd !== undefined && await commonGitDir(cwd) !== record.commonDir) {
        throw new WorkspaceError('permission', '工作区不属于当前仓库')
      }
      if (!await exists(record.cwd)) {
        await fs.unlink(metadata(id))
        return {}
      }
      if (await emptyDirectory(record.cwd)) {
        // 上次清理只差空目录（被占用）时，空目录不含任何数据，直接收尾。
        await fs.rmdir(record.cwd).catch(() => undefined)
        await fs.unlink(metadata(id))
        return {}
      }
      if (!await matches(record)) throw new WorkspaceError('permission', '独立工作区路径已变化')
      if (!discard) {
        const status = await runGit(record.cwd, ['status', '--porcelain', '--untracked-files=all', '--ignored=matching'], { readOnly: true })
        if (status.stdout !== '' || status.truncated) throw new WorkspaceError('not_empty', '独立工作区有未保存或被忽略的文件，请先处理')
      }
      if (busy()) throw new WorkspaceError('conflict', '此目标仍有任务或终端在运行，请结束后再清理独立工作区')
      try {
        await runGit(cwd ?? record.root, ['worktree', 'remove', ...(discard ? ['--force'] : []), '--', record.cwd], { timeoutMs: 25_000 })
      } catch (error) {
        // 内容与 git 登记已删除、只剩被占用的空目录时视为清理完成，目录由占用进程退出后再删。
        if (!await emptyDirectory(record.cwd)) throw error
      }
      await fs.unlink(metadata(id))
      return {}
    })
  }

  async function verify(id: string, cwd: string, repository?: string): Promise<void> {
    const record = await read(validateId(id))
    if (record?.cwd !== cwd || !await matches(record)) throw new WorkspaceError('permission', '独立工作区路径已变化')
    if (repository !== undefined && await commonGitDir(repository) !== record.commonDir) {
      throw new WorkspaceError('permission', '工作区不属于当前仓库')
    }
  }

  const handlers: WorkspaceHandlers = {
    'git.worktree.list': async (params) => {
      const cwd = validate(params)
      const commonDir = await commonGitDir(cwd)
      if (!await exists(metadataDir)) return { worktrees: [] }
      const names = (await fs.readdir(metadataDir)).filter((name) => name.endsWith('.json'))
      const worktrees: ManagedGitWorktree[] = []
      for (const name of names) {
        const id = name.slice(0, -5)
        if (!WORKTREE_ID.test(id)) continue
        const record = await read(id)
        if (record?.commonDir === commonDir && await exists(record.cwd)) worktrees.push(await publicRecord(record))
      }
      return { worktrees }
    },
    'git.worktree.create': async (params) => {
      const { base: _base, ...worktree } = await create(params)
      return worktree
    },
    'git.worktree.remove': async (params) => remove(params.id, validate(params)),
  }
  return { create, remove, verify, handlers }
}
