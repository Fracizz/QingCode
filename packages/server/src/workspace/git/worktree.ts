import { LandedReader } from './landed'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { ManagedGitWorktree } from '@qn/protocol'
import { WorkspaceError, type WorkspaceHandlers } from '../registry'
import { gitRoot, runGit } from './run'

type RecordOnDisk = Omit<ManagedGitWorktree, 'projectCwd'> & { commonDir: string; base: string; targetRef?: string; relativeProject?: string }
const WORKTREE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const exists = (name: string) => fs.access(name).then(() => true, () => false)

async function commonGitDir(cwd: string): Promise<string> {
  const result = await runGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { readOnly: true })
  return fs.realpath(result.stdout.trim())
}

export function createWorktreeHandlers(stateDir: string, busy: () => boolean, removed?: (root: string) => Promise<void>): WorkspaceHandlers {
  const landed = new LandedReader(stateDir)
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
        ...(typeof value.targetRef === 'string' ? { targetRef: value.targetRef } : {}),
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

  async function managed(cwd: string, id: unknown) {
    const record = await read(validateId(id))
    return record && record.commonDir === await commonGitDir(cwd) && await matches(record) ? record : null
  }

  return {
    'git.pr.status': async (params) => {
      const cwd = validate(params)
      const dir = params.id === undefined ? cwd : (await managed(cwd, params.id))?.cwd
      return dir ? landed.pullDetails(dir, params.failureFor) : { status: null }
    },
    'git.worktree.landed': async (params) => {
      const cwd = validate(params)
      // 旧客户端可能仍按主项目路径轮询。没有管理标识时不执行任何 Git 比较。
      if (params.id === undefined) return { status: null }
      const record = await managed(cwd, params.id)
      const target = params.targetRef ?? record?.targetRef
      if (!record || typeof target !== 'string') return { status: null }
      return { status: await landed.read(record.cwd, target) }
    },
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
        if (old && await matches(old)) return publicRecord(old)
        const worktree = checkout(id)
        if (await exists(worktree)) throw new WorkspaceError('exists', '独立工作区路径已存在')
        await fs.mkdir(directory, { recursive: true, mode: 0o700 })
        await fs.mkdir(metadataDir, { recursive: true, mode: 0o700 })
        const branch = branchOf(id)
        const commit = old?.base ?? (await runGit(root, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`],
          { readOnly: true })).stdout.trim()
        const relativeProject = path.relative(await fs.realpath(root), await fs.realpath(cwd))
        // 固定创建提交用于重试，另存分支引用用于比较。提交号、标签或游离 HEAD 不能推断合入目标。
        let record = old
        if (!record) {
          const ref = await runGit(root, ['rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', base],
            { readOnly: true }).then((result) => result.stdout.trim(), () => '')
          const targetRef = /^refs\/(heads|remotes)\//.test(ref) ? ref : undefined
          record = { id, root, cwd: worktree, branch, base: commit, commonDir, targetRef,
            ...(relativeProject ? { relativeProject } : {}) }
          const tmp = `${metadata(id)}.tmp`
          await fs.writeFile(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 })
          await fs.rename(tmp, metadata(id))
        }
        const ref = await runGit(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { readOnly: true, okCodes: [0, 1] })
        const args = ref.code === 0 ? ['worktree', 'add', '--', worktree, branch]
          : ['worktree', 'add', '-b', branch, '--', worktree, commit]
        await runGit(root, args, { timeoutMs: 25_000 })
        return publicRecord(record)
      })
    },
    'git.worktree.remove': async (params) => {
      const cwd = validate(params)
      const id = validateId(params.id)
      return mutate(id, async () => {
        const record = await read(id)
        if (!record) return {}
        if (await commonGitDir(cwd) !== record.commonDir) throw new WorkspaceError('permission', '工作区不属于当前仓库')
        if (!await exists(record.cwd)) {
          await removed?.(record.cwd)
          await fs.unlink(metadata(id))
          return {}
        }
        if (!await matches(record)) throw new WorkspaceError('permission', '独立工作区路径已变化')
        const status = await runGit(record.cwd, ['status', '--porcelain', '--untracked-files=all', '--ignored=matching'], { readOnly: true })
        if (status.stdout !== '' || status.truncated) throw new WorkspaceError('not_empty', '独立工作区有未保存或被忽略的文件，请先处理')
        if (busy()) throw new WorkspaceError('conflict', '此目标仍有任务或终端在运行，请结束后再清理独立工作区')
        await runGit(cwd, ['worktree', 'remove', '--', record.cwd], { timeoutMs: 25_000 })
        await removed?.(record.cwd)
        await fs.unlink(metadata(id))
        return {}
      })
    },
  }
}
