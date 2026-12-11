import { copyFile, mkdtemp, rm, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_FRAME_BYTES, type DelegationDiff } from '@qn/protocol'
import { DEFAULT_MAX_STDOUT, runGit } from '../workspace/git/run'

const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames']

/**
 * 在临时索引里用 intent-to-add 登记未跟踪文件，再拿基准与工作区比较。
 * 只登记路径、不读入内容：`add -A` 会把未跟踪的大文件写进仓库对象库，清理工作区后也留在 .git 里。
 * 真实索引原样不动，忽略文件按 .gitignore 排除。
 */
async function withIntentIndex<T>(cwd: string, read: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const index = await runGit(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], { readOnly: true })
  const dir = await mkdtemp(join(tmpdir(), 'qn-delegation-index-'))
  const env = { GIT_INDEX_FILE: join(dir, 'index') }
  try {
    try {
      const source = index.stdout.trimEnd()
      const times = await stat(source)
      await copyFile(source, env.GIT_INDEX_FILE)
      // 保留索引的时间基准，Git 才会重新读取在同一时刻写入的等长文件。
      await utimes(env.GIT_INDEX_FILE, times.atime, times.mtime)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      await runGit(cwd, ['read-tree', 'HEAD'], { env })
    }
    await runGit(cwd, ['-c', 'core.splitIndex=false', 'add', '--intent-to-add', '--', '.'], { env })
    return await read(env)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** `--shortstat` 只输出一行汇总，文件再多也不会超出输出上限（之前按文件名列表计数，文件过多时直接报错）。 */
export function parseShortstat(output: string): number {
  const match = /(\d+) files? changed/.exec(output)
  return match ? Number(match[1]) : 0
}

async function countFiles(cwd: string, base: string, env: NodeJS.ProcessEnv): Promise<number> {
  const stat = await runGit(cwd, [...diffArgs, '--shortstat', base, '--'], { readOnly: true, env })
  return parseShortstat(stat.stdout)
}

/** 工作区最终内容相对基准的改动文件数，已提交、未提交和未跟踪的改动都算在内。 */
export function countWorktreeChanges(cwd: string, base: string): Promise<number> {
  return withIntentIndex(cwd, (env) => countFiles(cwd, base, env))
}

/** 能装进一帧的补丁：UTF-8 原样传输，含其他编码文本时按字节 base64 传输，超限时只返回文件数。 */
export function packPatch(raw: Buffer, diff: Omit<DelegationDiff, 'patch'>): DelegationDiff {
  let packed: DelegationDiff
  try {
    packed = { ...diff, patch: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw) }
  } catch {
    // GBK 等非 UTF-8 文本：保留原始字节，CLI 写文件时还原，git apply 才能逐字节对上。
    packed = { ...diff, patch: raw.toString('base64'), encoding: 'base64' }
  }
  // JSON 转义后仍须装入一帧，为 daemon 与 ProjectBridge 的包装字段留出空间。
  return Buffer.byteLength(JSON.stringify(packed)) > MAX_FRAME_BYTES - 1024
    ? { ...diff, patch: '', truncated: true }
    : packed
}

export async function diffWorktree(cwd: string, base: string): Promise<DelegationDiff> {
  const head = (await runGit(cwd, ['rev-parse', '--verify', 'HEAD'], { readOnly: true })).stdout.trim()
  return withIntentIndex(cwd, async (env) => {
    const files = await countFiles(cwd, base, env)
    const diff = { base, head, files }
    const { stdoutRaw, truncated } = await runGit(cwd,
      ['-c', 'core.quotepath=true', ...diffArgs, '--binary', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', base, '--'],
      { env, readOnly: true, maxStdout: DEFAULT_MAX_STDOUT })
    return truncated ? { ...diff, patch: '', truncated: true } : packPatch(stdoutRaw, diff)
  })
}
