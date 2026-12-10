import type { Dirent } from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import type { FsRepoCandidate, FsRepoScan } from '@qn/protocol'
import { nativeAgentCwd } from '../paths'
import { runFs } from './io'
import { requireAbsolutePath } from './logic'

export const REPO_SCAN_DEFAULT_DEPTH = 3
export const REPO_SCAN_MAX_DEPTH = 5
export const REPO_SCAN_DEFAULT_LIMIT = 200
const REPO_SCAN_TIMEOUT_MS = 5_000

// 依赖目录通常很大且不会是独立项目，扫描时跳过。
const SKIPPED_DIRS = new Set(['node_modules', '__pycache__'])

function boundedInt(value: unknown, fallback: number, max: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? Math.min(value, max) : fallback
}

export function parseRepoScanParams(p: Record<string, unknown>): { path: string; maxDepth: number; limit: number } {
  return {
    path: nativeAgentCwd(requireAbsolutePath(p.path)),
    maxDepth: boundedInt(p.maxDepth, REPO_SCAN_DEFAULT_DEPTH, REPO_SCAN_MAX_DEPTH),
    limit: boundedInt(p.limit, REPO_SCAN_DEFAULT_LIMIT, REPO_SCAN_DEFAULT_LIMIT),
  }
}

/** 子目录是否值得继续扫描：隐藏目录、依赖目录和符号链接都跳过，避免越出父目录或进入循环。 */
export function shouldDescend(entry: Pick<Dirent, 'name' | 'isDirectory'>): boolean {
  return entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED_DIRS.has(entry.name)
}

/** `.git` 可以是目录，也可以是 worktree 和子模块使用的文件。 */
export function hasGitEntry(entries: readonly Pick<Dirent, 'name'>[]): boolean {
  return entries.some((entry) => entry.name === '.git')
}

export type RepoScanDeps = {
  readDir: (dir: string) => Promise<Dirent[]>
  now: () => number
}

const defaultDeps: RepoScanDeps = {
  readDir: (dir) => fsp.readdir(dir, { withFileTypes: true }),
  now: () => Date.now(),
}

/** 按层广度优先扫描，结果按层级和路径排序；超过数量或时间上限时返回已找到的部分。 */
export async function scanRepos(
  root: string, maxDepth: number, limit: number, deps: RepoScanDeps = defaultDeps,
): Promise<FsRepoScan> {
  const deadline = deps.now() + REPO_SCAN_TIMEOUT_MS
  const rootEntries = await deps.readDir(root)
  const repos: FsRepoCandidate[] = []
  let truncated = false
  let level = rootEntries.filter(shouldDescend).map((entry) => path.join(root, entry.name))
  for (let depth = 1; depth <= maxDepth && level.length > 0 && !truncated; depth += 1) {
    const next: string[] = []
    for (const dir of level.sort()) {
      if (repos.length >= limit || deps.now() > deadline) {
        truncated = true
        break
      }
      // 无权限或扫描期间被删除的目录直接跳过，不影响其他结果。
      const entries = await deps.readDir(dir).catch(() => null)
      if (!entries) continue
      if (hasGitEntry(entries)) {
        repos.push({ path: dir, name: path.basename(dir), depth })
        continue
      }
      if (depth < maxDepth) next.push(...entries.filter(shouldDescend).map((entry) => path.join(dir, entry.name)))
    }
    level = next
  }
  return { path: root, isRepo: hasGitEntry(rootEntries), repos, truncated }
}

export async function fsFindRepos(p: Record<string, unknown>): Promise<FsRepoScan> {
  const params = parseRepoScanParams(p)
  return runFs(() => scanRepos(path.resolve(params.path), params.maxDepth, params.limit))
}
