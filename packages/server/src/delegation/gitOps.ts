import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import {
  DELEGATION_BUNDLE_MAX_BYTES, DELEGATION_REPO_MAX_SHAS, MAX_FRAME_BYTES, isGitObjectId,
  type DelegationRepoInfo,
} from '@qn/protocol'
import { AgentHostError } from '../agentHost'
import { WorkspaceError } from '../workspace/index'
import { gitRemotes } from '../workspace/git/handlers'
import { GitRunError, gitRoot, runGit } from '../workspace/git/run'

type Json = Record<string, unknown>

const MAX_EXCLUDE = 64
const BUNDLE_TIMEOUT_MS = 120_000

function requirePath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0') || !isAbsolute(value)) {
    throw new WorkspaceError('params', '需要仓库内目录的绝对路径。')
  }
  return value
}

function requireSha(value: unknown): string {
  if (!isGitObjectId(value)) throw new WorkspaceError('params', '提交号必须是 40 或 64 位小写十六进制。')
  return value
}

function shaList(value: unknown, max: number): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > max) throw new WorkspaceError('params', '提交号列表过多或格式不对。')
  return [...new Set(value.map(requireSha))]
}

/** 传入提交号中，本仓库里确实是提交对象的那些（一次 cat-file，不逐个起进程）。 */
async function existingCommits(root: string, shas: string[]): Promise<string[]> {
  if (!shas.length) return []
  const result = await runGit(root, ['cat-file', '--batch-check'], { readOnly: true, input: shas.join('\n') + '\n' })
  const found = new Set<string>()
  for (const line of result.stdout.split('\n')) {
    const [sha, type] = line.split(' ')
    if (sha && type === 'commit') found.add(sha)
  }
  return shas.filter((sha) => found.has(sha))
}

/** 同一仓库里的目录：在 Git 仓库内才有意义，否则统一 not_repo，由桌面降级为 not_git。 */
export function createDelegationGit(stateDir: string) {
  const tmpRoot = join(stateDir, 'delegation', 'tmp')

  async function repo(params: Json): Promise<DelegationRepoInfo> {
    const path = requirePath(params.path)
    const has = shaList(params.has, DELEGATION_REPO_MAX_SHAS)
    const root = await gitRoot(path)
    const prefix = (await runGit(path, ['rev-parse', '--show-prefix'], { readOnly: true })).stdout.trim().replace(/\/+$/, '')
    // 空仓库没有 HEAD，分离 HEAD 没有分支名，两种都不是错误。
    const head = (await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { readOnly: true, okCodes: [0, 1] })).stdout.trim()
    const branch = (await runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { readOnly: true, okCodes: [0, 1] })).stdout.trim()
    const refs = await runGit(root, ['for-each-ref', '--format=%(objectname)', 'refs/remotes'], { readOnly: true })
    const remoteHeads = [...new Set(refs.stdout.split('\n').map((line) => line.trim()).filter(isGitObjectId))].slice(0, DELEGATION_REPO_MAX_SHAS)
    return {
      root, prefix, head: isGitObjectId(head) ? head : null, branch: branch || null,
      remotes: (await gitRemotes({ cwd: root })).remotes, remoteHeads, has: await existingCommits(root, has),
    }
  }

  async function bundle(params: Json): Promise<{ data: string; bytes: number }> {
    const path = requirePath(params.path)
    const sha = requireSha(params.sha)
    const exclude = shaList(params.exclude, MAX_EXCLUDE).filter((item) => item !== sha)
    const root = await gitRoot(path)
    if (!(await existingCommits(root, [sha])).length) throw new WorkspaceError('not_found', '发起方仓库没有该基线提交。')
    // 排除项在本仓库不存在时无法作为前置条件，直接丢弃，体积只是更大一点。
    const known = await existingCommits(root, exclude)
    // `git bundle create` 不接受裸提交号，所以直接用 pack-objects 生成包，再自己写 bundle 头。
    // 这样不必在发起方仓库里造临时引用。
    const pack = await runGit(root, ['pack-objects', '--stdout', '--revs', '-q'], {
      readOnly: true, timeoutMs: BUNDLE_TIMEOUT_MS, maxStdout: DELEGATION_BUNDLE_MAX_BYTES + 4096,
      input: [sha, ...known.map((item) => '^' + item), '', ''].join('\n'),
    })
    const header = Buffer.from([
      sha.length === 64 ? '# v3 git bundle\n@object-format=sha256\n' : '# v2 git bundle\n',
      ...known.map((item) => `-${item} prerequisite\n`),
      `${sha} refs/qn/base/${sha}\n\n`,
    ].join(''))
    const bytes = header.length + pack.stdoutRaw.length
    if (pack.truncated || bytes > DELEGATION_BUNDLE_MAX_BYTES) {
      throw new AgentHostError('bundle_too_large', '基线提交的增量过大，无法经桌面传输。请先把基线推送到共享远端。')
    }
    return { data: Buffer.concat([header, pack.stdoutRaw]).toString('base64'), bytes }
  }

  async function importBundle(params: Json): Promise<{ ref: string }> {
    const path = requirePath(params.path)
    const sha = requireSha(params.sha)
    const { data } = params
    if (typeof data !== 'string' || !data || data.length > Math.ceil(DELEGATION_BUNDLE_MAX_BYTES * 4 / 3) + 8 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      throw new WorkspaceError('params', 'bundle 数据无效。')
    }
    const raw = Buffer.from(data, 'base64')
    if (raw.length > DELEGATION_BUNDLE_MAX_BYTES) throw new AgentHostError('bundle_too_large', 'bundle 超过大小上限。')
    const root = await gitRoot(path)
    await mkdir(tmpRoot, { recursive: true, mode: 0o700 })
    const dir = await mkdtemp(join(tmpRoot, 'import-'))
    try {
      const file = join(dir, 'base.bundle')
      await writeFile(file, raw, { mode: 0o600 })
      // unbundle 只把对象写进对象库并校验前置提交，不动任何引用、HEAD 和工作区。
      let listed: string
      try {
        listed = (await runGit(root, ['bundle', 'unbundle', file], { timeoutMs: BUNDLE_TIMEOUT_MS })).stdout
      } catch (error) {
        if (error instanceof GitRunError && /prerequisite|lacks/i.test(error.result.stderr)) {
          throw new AgentHostError('prereq_missing', '执行方仓库缺少 bundle 依赖的提交。')
        }
        throw new AgentHostError('bundle_invalid', 'bundle 无法导入。')
      }
      if (!listed.split('\n').some((line) => line.startsWith(sha + ' '))) {
        throw new AgentHostError('bundle_invalid', 'bundle 不包含指定的基线提交。')
      }
      const present = await existingCommits(root, [sha])
      if (!present.length) throw new AgentHostError('bundle_invalid', 'bundle 导入后仍缺少基线提交。')
      // 命名空间 refs/qn 下的引用只用来保住对象不被 gc，不是分支。
      const ref = `refs/qn/base/${sha}`
      await runGit(root, ['update-ref', ref, sha])
      return { ref }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  async function applyPatch(params: Json): Promise<{ files: number; conflicts: string[] }> {
    const path = requirePath(params.path)
    const { patch, encoding, check } = params
    if (typeof patch !== 'string' || !patch || (encoding !== undefined && encoding !== 'base64') ||
        (check !== undefined && typeof check !== 'boolean') || patch.length > MAX_FRAME_BYTES) {
      throw new WorkspaceError('params', '补丁内容无效。')
    }
    const input = encoding === 'base64' ? Buffer.from(patch, 'base64') : Buffer.from(patch, 'utf8')
    // 在仓库根执行：git apply 在子目录里会忽略子目录以外的路径，而补丁路径相对仓库根。
    const root = await gitRoot(path)
    const unmerged = await runGit(root, ['ls-files', '--unmerged'], { readOnly: true })
    if (unmerged.stdout.trim()) throw new AgentHostError('unmerged', '仓库有未解决的冲突，请先处理后再应用补丁。')
    const numstat = await runGit(root, ['apply', '--numstat', '-'], { input }).catch((error: unknown) => {
      if (error instanceof GitRunError) throw new AgentHostError('apply_failed', '补丁格式无效。')
      throw error
    })
    const files = numstat.stdout.split('\n').filter((line) => line.trim()).length
    if (files === 0) throw new AgentHostError('apply_failed', '补丁没有改动。')
    const result = await runGit(root, ['apply', '--3way', '--whitespace=nowarn', ...(check === true ? ['--check'] : []), '-'], {
      input, okCodes: [0, 1],
    })
    const conflicts = [...result.stderr.matchAll(/^Applied patch to '(.*)' with conflicts\.$/gm)].map((match) => match[1]!)
    if (result.code !== 0 && !conflicts.length) {
      const reason = result.stderr.split('\n').filter((line) => /^error:/.test(line)).slice(0, 3).join(' ').slice(0, 500)
      throw new AgentHostError('apply_failed', reason || '补丁无法应用。')
    }
    return { files, conflicts }
  }

  return { repo, bundle, importBundle, applyPatch }
}
