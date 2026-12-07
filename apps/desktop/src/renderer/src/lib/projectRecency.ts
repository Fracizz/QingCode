import { projectPathKey, sortProjectsByRecency } from '@qn/codex-client'
import type { Project } from '../../../shared/backendApi'
import type { ThreadSummary } from './threads'

type ThreadListLike = { targetId: string; cwd: string | null; threads: readonly ThreadSummary[] }

/**
 * 每个项目最近一次对话更新时间：合并主机完整列表与项目自己的列表，取最大值。
 * 还没读到任何对话时退回上次打开时间，未连接的主机不会全部沉底。
 */
export function projectRecency(projects: readonly Project[], lists: Iterable<ThreadListLike>): Map<string, number> {
  const latest = new Map<string, number>()
  const bump = (key: string, value: number) => {
    if (value > (latest.get(key) ?? 0)) latest.set(key, value)
  }
  for (const { targetId, cwd, threads } of lists) {
    for (const thread of threads) {
      bump(`${targetId}\n${projectPathKey(cwd ?? thread.cwd)}`, thread.updatedAt)
    }
  }
  return new Map(projects.map((project) => [
    project.id, latest.get(`${project.targetId}\n${projectPathKey(project.path)}`) ?? project.lastOpenedAt,
  ]))
}

export function sortByRecency(projects: readonly Project[], recency: ReadonlyMap<string, number>, pinned: readonly string[]): Project[] {
  return sortProjectsByRecency(projects, recency, pinned, (project) => project.id)
}
