import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_FRAME_BYTES, type DelegationDiff } from '@qn/protocol'
import { DEFAULT_MAX_STDOUT, runGit } from '../workspace/git/run'
import { WorkspaceError } from '../workspace/registry'

const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames']

async function withWorktreeIndex<T>(cwd: string, head: string, read: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const index = await runGit(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], { readOnly: true })
  const dir = await mkdtemp(join(tmpdir(), 'qn-delegation-index-'))
  const env = { GIT_INDEX_FILE: join(dir, 'index') }
  try {
    // 沿用已跟踪路径（包括已经暂存的忽略文件），再以工作区内容更新临时索引。
    try {
      await copyFile(index.stdout.trimEnd(), env.GIT_INDEX_FILE)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      await runGit(cwd, ['read-tree', head], { env })
    }
    await runGit(cwd, ['-c', 'core.splitIndex=false', 'add', '-A', '--', '.'], { env })
    return await read(env)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function countFiles(cwd: string, revisions: string[], env?: NodeJS.ProcessEnv): Promise<number> {
  const names = await runGit(cwd, [...diffArgs, '--name-only', '-z', ...revisions, '--'], { readOnly: true, env })
  if (names.truncated) throw new WorkspaceError('git_failed', '派发工作区的改动文件列表过长。')
  return names.stdout.split('\0').length - 1
}

export async function countWorktreeChanges(cwd: string, base: string): Promise<number> {
  const status = await runGit(cwd, ['status', '--porcelain', '-z', '--untracked-files=all'], { readOnly: true })
  if (!status.stdout && !status.truncated) return countFiles(cwd, [base, 'HEAD'])
  // 按最终内容对比基准，避免已提交改动被后续工作区改动抵消时多计。
  return withWorktreeIndex(cwd, 'HEAD', (env) => countFiles(cwd, ['--cached', base], env))
}

export async function diffWorktree(cwd: string, base: string): Promise<DelegationDiff> {
  const head = (await runGit(cwd, ['rev-parse', '--verify', 'HEAD'], { readOnly: true })).stdout.trim()
  return withWorktreeIndex(cwd, head, async (env) => {
    const files = await countFiles(cwd, ['--cached', base], env)
    const diff = { patch: '', base, head, files }
    const { stdoutRaw, truncated } = await runGit(cwd,
      ['-c', 'core.quotepath=true', ...diffArgs, '--cached', '--binary', '--src-prefix=a/', '--dst-prefix=b/', base, '--'],
      { env, readOnly: true, maxStdout: DEFAULT_MAX_STDOUT })
    if (truncated) return { ...diff, truncated: true }
    try {
      diff.patch = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdoutRaw)
    } catch {
      throw new WorkspaceError('git_failed', '派发补丁含有无法以 UTF-8 传输的文本。')
    }
    // JSON 转义后仍须装入一帧，为 daemon 与 ProjectBridge 的包装字段留出空间。
    return Buffer.byteLength(JSON.stringify(diff)) > MAX_FRAME_BYTES - 1024
      ? { ...diff, patch: '', truncated: true }
      : diff
  })
}
