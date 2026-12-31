import fs from 'node:fs'
import path from 'node:path'
import type { GitBranch, GitBranchStatus, GitCommit, GitDiffStat, GitRemoteAddress, GitStatusResult, GitWorkspaceInfo } from '@qn/protocol'
import { fromWindowsSftpPath } from '../paths'
import { WorkspaceError } from '../registry'
import { isEmptyRepoError, isMissingObjectError, mergeOutput } from './errors'
import {
  BRANCH_FORMAT,
  LOG_FORMAT,
  countAddedLines,
  parseBranchRefs,
  parseLog,
  parseNameStatus,
  parseNumstat,
  parseRemoteAddresses,
  parseStatus,
  splitNul,
} from './parse'
import {
  canonicalizeRepoRelative,
  needCaseCanonicalization,
  planSwitch,
  toRepoRelative,
} from './pure'
import {
  DIFF_MAX_STDOUT,
  GitRunError,
  NETWORK_TIMEOUT_MS,
  SHOW_MAX_STDOUT,
  gitRoot,
  hasHead,
  runGit,
  type RunGitOptions,
} from './run'

type Params = Record<string, unknown>

// 面板会反复请求行数。未跟踪文件只能逐个读取，限制数量与字节数，避免未忽略的构建产物拖慢目标机。
const UNTRACKED_STAT_FILES = 500
const UNTRACKED_STAT_FILE_BYTES = 1024 * 1024
const UNTRACKED_STAT_TOTAL_BYTES = 16 * 1024 * 1024

function requireString(params: Params, key: string): string {
  const value = params[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new WorkspaceError('params', `${key} 必须是非空字符串`)
  }
  return value
}

function optionalString(params: Params, key: string): string | undefined {
  const value = params[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.length === 0) {
    throw new WorkspaceError('params', `${key} 必须是非空字符串`)
  }
  return value
}

function optionalBool(params: Params, key: string): boolean {
  const value = params[key]
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') throw new WorkspaceError('params', `${key} 必须是布尔值`)
  return value
}

function optionalInt(params: Params, key: string): number | undefined {
  const value = params[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new WorkspaceError('params', `${key} 必须是整数`)
  }
  return value
}

function requireCwd(params: Params): string {
  const cwd = requireString(params, 'cwd')
  if (!path.isAbsolute(cwd)) throw new WorkspaceError('params', 'cwd 必须是绝对路径')
  return cwd
}

function requirePaths(params: Params): string[] {
  const value = params.paths
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((item) => typeof item !== 'string' || item.length === 0)
  ) {
    throw new WorkspaceError('params', 'paths 必须是非空字符串数组')
  }
  return value as string[]
}

/** ref / 分支 / 远端名要放在选项位置之前，禁止以 '-' 开头冒充选项。 */
function safeRef(value: string, label: string): string {
  if (value.startsWith('-') || value.includes('\0')) {
    // i18n-ignore: 按实际取值在词典登记整句
    throw new WorkspaceError('params', `${label} 非法`)
  }
  return value
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function nullDevice(): string {
  return process.platform === 'win32' ? 'NUL' : '/dev/null'
}

/** 仓库根相对路径；Windows 上再按磁盘真实大小写归一，避免 git pathspec 静默匹配不到。 */
function toRel(root: string, value: string): string {
  const rel = toRepoRelative(root, value)
  if (!needCaseCanonicalization(root)) return rel
  return canonicalizeRepoRelative(root, rel, (dir) => fs.readdirSync(dir))
}

function repoPaths(root: string, values: string[]): string[] {
  return values.map((value) => toRel(root, value))
}

/** -- 只分隔命令参数。面板给出实际路径，避免 [id] 等文件名匹配到其他文件。 */
function literalPaths(paths: string[]): string[] {
  return ['--', ...paths.map((name) => `:(literal)${name}`)]
}

// 路径可能在任意字节处截断，不能把残缺的文件名交给暂存或清理操作。
function pathOutput(result: { stdout: string; truncated: boolean }): string {
  if (result.truncated) throw new WorkspaceError('too_large', '结果已截断')
  return result.stdout
}

/** 用 ls-files 取「git 已知」的路径，避免把未跟踪路径传给 restore 导致整批失败。 */
async function listTracked(root: string, rels: string[], includeHead = false): Promise<string[]> {
  // 暂存删除和重命名后，旧路径只在 HEAD 里，取消暂存时也要恢复它们。
  const args = ['ls-files', '-z', ...(includeHead ? ['--with-tree=HEAD'] : []), ...literalPaths(rels)]
  const res = await runGit(root, args, { readOnly: true })
  return splitNul(pathOutput(res))
}

/** -z + --untracked-files=all 列出每个未跟踪文件，而不是目录。 */
async function listUntracked(root: string, rels: string[]): Promise<string[]> {
  const res = await runGit(
    root,
    ['status', '--porcelain=v2', '-z', '--untracked-files=all', ...literalPaths(rels)],
    { readOnly: true },
  )
  return parseStatus(pathOutput(res))
    .files.filter((file) => file.index === '?')
    .map((file) => file.path)
}

function isFile(root: string, rel: string): boolean {
  try {
    return fs.statSync(path.join(root, rel)).isFile()
  } catch {
    return false
  }
}

export async function gitStatus(params: Params): Promise<GitStatusResult> {
  const root = await gitRoot(requireCwd(params))
  const res = await runGit(
    root,
    ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all'],
    { readOnly: true },
  )
  return { root, ...parseStatus(pathOutput(res)), supportsDiscardUnstaged: true, supportsLiteralPaths: true }
}

// Conversation lists need the current checkout even before the first commit.
// Avoid touching the index, enumerating files, or resolving a remote.
export async function gitWorkspaceInfo(params: Params): Promise<GitWorkspaceInfo | null> {
  const cwd = requireCwd(params)
  // Relative Git paths are based on the physical directory, even through symlinks.
  const dir = await fs.promises.realpath(process.platform === 'win32' ? fromWindowsSftpPath(cwd) : cwd)
  const repo = await runGit(dir, ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'],
    { readOnly: true, okCodes: [0, 128] })
  if (repo.code !== 0 || repo.truncated) return null
  const paths = repo.stdout.replace(/\r?\n$/, '').split(/\r?\n/)
  const [root, gitDir, commonDir] = paths
  if (paths.length !== 3 || !root || !gitDir || !commonDir) return null
  const head = await runGit(dir, ['symbolic-ref', '--quiet', 'HEAD'], { readOnly: true, okCodes: [0, 1] })
  return {
    root: path.resolve(root),
    branch: head.code === 0 ? head.stdout.trim().replace(/^refs\/heads\//, '') : null,
    linked: path.resolve(dir, gitDir) !== path.resolve(dir, commonDir),
  }
}

export async function gitBranchStatus(params: Params): Promise<GitBranchStatus> {
  const root = await gitRoot(requireCwd(params))
  const head = await runGit(root, ['symbolic-ref', '--quiet', 'HEAD'], { readOnly: true, okCodes: [0, 1] })
  const ref = head.stdout.trim()
  const branch = ref ? ref.replace(/^refs\/heads\//, '') : null
  if (!branch) return { root, branch, ahead: 0, behind: 0 }

  // 只读取当前分支及其跟踪引用，避免访问索引或枚举工作区文件。
  const result = await runGit(root, ['for-each-ref', '--count=1',
    '--format=%(refname)%00%(upstream:short)%00%(upstream:track,nobracket)', '--', ref], { readOnly: true })
  const [matched, upstream, tracking] = result.stdout.trimEnd().split('\0')
  if (matched !== ref || !upstream) return { root, branch, ahead: 0, behind: 0 }
  return { root, branch, upstream, ahead: Number(/\bahead (\d+)/.exec(tracking ?? '')?.[1] ?? 0),
    behind: Number(/\bbehind (\d+)/.exec(tracking ?? '')?.[1] ?? 0) }
}

export async function gitDiff(params: Params): Promise<{ diff: string; truncated: boolean }> {
  const root = await gitRoot(requireCwd(params))
  const commit = optionalString(params, 'commit')
  const staged = optionalBool(params, 'staged')
  const fromHead = !staged && commit === undefined && optionalBool(params, 'fromHead')
  const emptyHead = fromHead && !(await hasHead(root))
  const contextLines = optionalInt(params, 'contextLines')
  const pathValue = optionalString(params, 'path')
  const rel = pathValue === undefined ? undefined : toRel(root, pathValue)
  const contextArg = contextLines === undefined ? [] : [`-U${clamp(contextLines, 0, 10_000)}`]
  const opts: RunGitOptions = { readOnly: true, maxStdout: DIFF_MAX_STDOUT }
  let args: string[]

  if (commit !== undefined) {
    args = [
      'show',
      '--format=',
      ...contextArg,
      safeRef(commit, 'commit'),
      ...(rel ? literalPaths([rel]) : []),
    ]
  } else if (rel !== undefined && !staged && isFile(root, rel) &&
    (emptyHead || (await listUntracked(root, [rel])).includes(rel))) {
    // 未跟踪文件不在索引里，git diff 看不到它；用 --no-index 与空设备对比。
    // --no-index 直接接收文件名，单独的 - 表示标准输入。
    args = ['diff', '--no-index', ...contextArg, '--', nullDevice(), rel === '-' ? './-' : rel]
    opts.okCodes = [0, 1]
  } else {
    args = [
      'diff',
      ...(staged ? ['--cached'] : fromHead && !emptyHead ? ['HEAD'] : []),
      ...contextArg,
      ...(rel ? literalPaths([rel]) : []),
    ]
  }

  const res = await runGit(root, args, opts)
  return { diff: res.stdout, truncated: res.truncated }
}

/** 未跟踪文件不在 git diff 里，整份内容都算新增。超出限制、读取失败和非普通文件不返回行数。 */
async function untrackedStats(root: string, names: string[]): Promise<GitDiffStat[]> {
  const stats: GitDiffStat[] = []
  let total = 0
  for (const name of names.slice(0, UNTRACKED_STAT_FILES)) {
    const file = path.join(root, name)
    try {
      const info = await fs.promises.lstat(file)
      if (!info.isFile() || info.size > UNTRACKED_STAT_FILE_BYTES) continue
      total += info.size
      if (total > UNTRACKED_STAT_TOTAL_BYTES) break
      const added = countAddedLines(await fs.promises.readFile(file))
      stats.push({ path: name, added, removed: added === null ? null : 0 })
    } catch {
      // 列出后被删除或无权读取的文件只是没有行数。
    }
  }
  return stats
}

export async function gitDiffStat(params: Params): Promise<{ staged: GitDiffStat[]; unstaged: GitDiffStat[] }> {
  const root = await gitRoot(requireCwd(params))
  const readOnly = { readOnly: true }
  const [staged, unstaged, untracked] = await Promise.all([
    runGit(root, ['diff', '--cached', '--numstat', '-z'], readOnly),
    runGit(root, ['diff', '--numstat', '-z'], readOnly),
    runGit(root, ['ls-files', '--others', '--exclude-standard', '-z'], readOnly),
  ])
  return {
    staged: parseNumstat(pathOutput(staged)),
    unstaged: [
      ...parseNumstat(pathOutput(unstaged)),
      ...(await untrackedStats(root, splitNul(pathOutput(untracked)))),
    ],
  }
}

export async function gitShow(
  params: Params,
): Promise<{ content: string; binary: boolean; exists: boolean }> {
  const root = await gitRoot(requireCwd(params))
  const rel = toRel(root, requireString(params, 'path'))
  const ref = safeRef(optionalString(params, 'ref') ?? 'HEAD', 'ref')
  try {
    const res = await runGit(root, ['show', `${ref}:${rel}`], {
      readOnly: true,
      maxStdout: SHOW_MAX_STDOUT,
    })
    if (res.stdoutRaw.includes(0)) return { content: '', binary: true, exists: true }
    if (res.truncated) throw new WorkspaceError('too_large', '文件过大，无法完整读取')
    return { content: res.stdout, binary: false, exists: true }
  } catch (err) {
    if (err instanceof GitRunError && isMissingObjectError(err.result.stderr)) {
      return { content: '', binary: false, exists: false }
    }
    throw err
  }
}

export async function gitStage(params: Params): Promise<Record<string, never>> {
  const root = await gitRoot(requireCwd(params))
  const rels = repoPaths(root, requirePaths(params))
  await runGit(root, ['add', ...literalPaths(rels)])
  return {}
}

export async function gitUnstage(params: Params): Promise<Record<string, never>> {
  const root = await gitRoot(requireCwd(params))
  const rels = repoPaths(root, requirePaths(params))
  const hasCommit = await hasHead(root)
  const tracked = await listTracked(root, rels, hasCommit)
  if (tracked.length === 0) return {}
  // 空仓库没有 HEAD，restore --staged 会失败，只能用 rm --cached（-f 兼容已暂存的新文件）。
  const args = hasCommit
    ? ['restore', '--staged', ...literalPaths(tracked)]
    : ['rm', '--cached', '-f', ...literalPaths(tracked)]
  await runGit(root, args)
  return {}
}

export async function gitDiscard(params: Params): Promise<Record<string, never>> {
  const root = await gitRoot(requireCwd(params))
  const rels = repoPaths(root, requirePaths(params))
  const includeUntracked = optionalBool(params, 'includeUntracked')
  if (params.source !== undefined && params.source !== 'index') throw new WorkspaceError('params', '参数无效')
  const tracked = await listTracked(root, rels)
  if (tracked.length > 0) {
    // 旧客户端按 HEAD 恢复；未暂存分组只撤销工作区相对索引的变化。
    const source = params.source !== 'index' && await hasHead(root) ? ['--source=HEAD'] : []
    await runGit(root, ['restore', '--worktree', ...source, ...literalPaths(tracked)])
  }
  if (includeUntracked) {
    const untracked = await listUntracked(root, rels)
    if (untracked.length > 0) await runGit(root, ['clean', '-f', ...literalPaths(untracked)])
  }
  return {}
}

export async function gitCommit(params: Params): Promise<{ commit: string }> {
  const root = await gitRoot(requireCwd(params))
  const message = requireString(params, 'message')
  if (!message.trim()) throw new WorkspaceError('params', '提交信息不能为空')
  const amend = optionalBool(params, 'amend')
  await runGit(root, ['commit', '-F', '-', ...(amend ? ['--amend'] : [])], { input: message })
  const res = await runGit(root, ['rev-parse', 'HEAD'], { readOnly: true })
  return { commit: res.stdout.trim() }
}

export async function gitBranches(
  params: Params,
): Promise<{ current: string | null; local: GitBranch[]; remote: GitBranch[] }> {
  const root = await gitRoot(requireCwd(params))
  const res = await runGit(
    root,
    ['for-each-ref', `--format=${BRANCH_FORMAT}`, 'refs/heads', 'refs/remotes'],
    { readOnly: true },
  )
  const parsed = parseBranchRefs(res.stdout)
  let current = parsed.current
  if (current === null) {
    // 空仓库没有任何 ref，此时仍应报出 HEAD 指向的分支名。
    const sym = await runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
      readOnly: true,
      okCodes: [0, 1],
    })
    const name = sym.stdout.trim()
    if (name) current = name
  }
  return { current, local: parsed.local, remote: parsed.remote }
}

export async function gitSwitch(params: Params): Promise<Record<string, never>> {
  const root = await gitRoot(requireCwd(params))
  const branch = safeRef(requireString(params, 'branch'), 'branch')
  const create = optionalBool(params, 'create')
  const res = await runGit(
    root,
    ['for-each-ref', `--format=${BRANCH_FORMAT}`, 'refs/heads', 'refs/remotes'],
    { readOnly: true },
  )
  await runGit(root, planSwitch(branch, create, parseBranchRefs(res.stdout)).args)
  return {}
}

export async function gitRemotes(params: Params): Promise<{ remotes: GitRemoteAddress[] }> {
  const root = await gitRoot(requireCwd(params))
  const res = await runGit(root, ['config', '--null', '--get-regexp', '^remote\\..+\\.url$'], {
    readOnly: true,
    okCodes: [0, 1],
  })
  if (res.truncated) throw new WorkspaceError('git_failed', 'Git 远端地址列表过长')
  return { remotes: parseRemoteAddresses(res.stdout) }
}

async function remoteCommand(
  params: Params,
  kind: 'fetch' | 'pull' | 'push',
): Promise<{ output: string }> {
  const root = await gitRoot(requireCwd(params))
  const remote = optionalString(params, 'remote')
  const branch = optionalString(params, 'branch')
  const setUpstream = optionalBool(params, 'setUpstream')
  const safeRemote = remote === undefined ? undefined : safeRef(remote, 'remote')
  const safeBranch = branch === undefined ? undefined : safeRef(branch, 'branch')
  // 只给 branch 时补 origin，否则 git 会把分支名当成 remote。
  const remoteArg =
    safeRemote !== undefined ? [safeRemote] : safeBranch !== undefined ? ['origin'] : []
  const branchArg = safeBranch === undefined ? [] : [safeBranch]
  let args: string[]
  if (kind === 'fetch') {
    args = ['fetch', '--prune', ...remoteArg]
  } else if (kind === 'pull') {
    args = ['pull', '--ff-only', ...remoteArg, ...branchArg]
  } else {
    args = ['push', ...(setUpstream ? ['-u'] : []), ...remoteArg, ...branchArg]
  }
  const res = await runGit(root, args, { timeoutMs: NETWORK_TIMEOUT_MS })
  return { output: mergeOutput(res.stdout, res.stderr) }
}

export async function gitFetch(params: Params): Promise<{ output: string }> {
  return remoteCommand(params, 'fetch')
}

export async function gitPull(params: Params): Promise<{ output: string }> {
  return remoteCommand(params, 'pull')
}

export async function gitPush(params: Params): Promise<{ output: string }> {
  return remoteCommand(params, 'push')
}

export async function gitLog(params: Params): Promise<{ commits: GitCommit[] }> {
  const root = await gitRoot(requireCwd(params))
  const limit = clamp(optionalInt(params, 'limit') ?? 50, 1, 500)
  const skip = Math.max(0, optionalInt(params, 'skip') ?? 0)
  const pathValue = optionalString(params, 'path')
  const rel = pathValue === undefined ? undefined : toRel(root, pathValue)
  const args = [
    'log',
    // 仓库提交图需要子提交在父提交之前，文件历史沿用默认排序和路径简化。
    ...(pathValue === undefined ? ['--topo-order'] : []),
    '--decorate=full',
    `--format=${LOG_FORMAT}`,
    '-n',
    String(limit),
    '--skip',
    String(skip),
    ...(rel ? literalPaths([rel]) : []),
  ]
  try {
    const res = await runGit(root, args, { readOnly: true })
    return { commits: parseLog(res.stdout) }
  } catch (err) {
    if (err instanceof GitRunError && isEmptyRepoError(err.result.stderr)) {
      return { commits: [] }
    }
    throw err
  }
}

export async function gitCommitFiles(
  params: Params,
): Promise<{ files: Array<{ path: string; origPath?: string; status: string }> }> {
  const root = await gitRoot(requireCwd(params))
  const commit = safeRef(requireString(params, 'commit'), 'commit')
  const res = await runGit(
    root,
    ['show', '--name-status', '-z', '--format=', '-M', '--root', commit],
    { readOnly: true },
  )
  return { files: parseNameStatus(pathOutput(res)) }
}
