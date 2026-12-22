import type { GitRemoteAddress } from '@qn/protocol'
import { t } from '@qn/codex-client'
import type { Project } from '../../../../shared/backendApi'
import { copyText } from '../../lib/clipboard'
import { scanProjectRepos } from '../../lib/projectGroups'
import { useCodex } from '../../store/codex'
import { baseName, isSamePath, relativePath } from '../explorer/treeModel'
import { serverCall } from '../workspace/serverCall'
import { describeGitError } from './gitModel'

export type RepoDir = { path: string; name: string }
export type RepoRemotes = RepoDir & { remotes: GitRemoteAddress[]; error?: string }

/** 项目组可能有上百个仓库，限制并发，避免目标机同时启动大量 git 进程。 */
const READ_CONCURRENCY = 6

export async function copyGitRemote(url: string): Promise<void> {
  const ok = await copyText(url)
  useCodex.setState({ notice: ok ? t('已复制 Git 地址') : t('复制 Git 地址失败') })
}

/** 去掉路径相同的目录，保留先出现的一项。 */
export function uniqueDirs(dirs: readonly RepoDir[], known: readonly RepoDir[] = []): RepoDir[] {
  const result: RepoDir[] = []
  for (const dir of dirs) {
    if (![...known, ...result].some((item) => isSamePath(item.path, dir.path))) result.push(dir)
  }
  return result
}

/** 无需扫描就能确定的目录：项目自身、项目组成员和附加目录。 */
export function knownRepoDirs(project: Project, members: readonly Project[]): RepoDir[] {
  return uniqueDirs([
    project, ...members, ...(project.extraDirs ?? []).map((path) => ({ path, name: baseName(path) || path })),
  ].map(({ path, name }) => ({ path, name })))
}

/** 扫描项目和附加目录内部的其他仓库，名称用相对路径，区分不同层级的同名仓库。 */
export async function scanRepoDirs(project: Project, known: readonly RepoDir[]): Promise<{ dirs: RepoDir[]; truncated: boolean }> {
  const scans = await Promise.all([project.path, ...(project.extraDirs ?? [])]
    .map((path) => scanProjectRepos(project.targetId, path)))
  const found = scans.flatMap((scan) => scan
    ? scan.repos.map((repo) => ({ path: repo.path, name: relativePath(scan.path, repo.path) || repo.name })) : [])
  return { dirs: uniqueDirs(found, known), truncated: scans.some((scan) => scan?.truncated) }
}

/** 逐个读取远端地址，保持传入顺序。不是仓库的目录直接略过，其他失败保留原因。 */
export async function readRepoRemotes(targetId: string, dirs: readonly RepoDir[], signal: AbortSignal): Promise<RepoRemotes[]> {
  const results: (RepoRemotes | null)[] = dirs.map(() => null)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < dirs.length && !signal.aborted) {
      const index = next++
      const dir = dirs[index]!
      try {
        const { remotes } = await serverCall(targetId, 'git.remotes', { cwd: dir.path })
        results[index] = { ...dir, remotes }
      } catch (error) {
        const { code, message } = describeGitError(error, t('读取 Git 远端地址失败'))
        if (code !== 'not_repo') results[index] = { ...dir, remotes: [], error: message }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, dirs.length) }, worker))
  return results.filter((item) => item !== null)
}
