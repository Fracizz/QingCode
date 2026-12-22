import { projectPathKey, sortProjectsByRecency } from '@qn/codex-client'
import type { Project } from '../../../shared/backendApi'
import type { ThreadSummary } from './threads'

type ThreadListLike = { targetId: string; cwd: string | null; threads: readonly ThreadSummary[] }

// 启动时各列表分批返回。按不可变的行数组缓存目录汇总，切换项目和加载状态变化时也能复用。
const listTimes = new WeakMap<readonly ThreadSummary[], { cwd: string | null; times: Map<string, number> }>()

function latestByPath({ cwd, threads }: ThreadListLike): ReadonlyMap<string, number> {
  const cached = listTimes.get(threads)
  if (cached?.cwd === cwd) return cached.times
  const directory = cwd === null ? null : projectPathKey(cwd)
  const times = new Map<string, number>()
  for (const thread of threads) {
    const key = directory ?? projectPathKey(thread.cwd)
    const time = thread.updatedAt
    if (time > (times.get(key) ?? 0)) times.set(key, time)
  }
  listTimes.set(threads, { cwd, times })
  return times
}

/**
 * 每个项目最近一次对话更新时间：合并主机完整列表与项目自己的列表，取最大值。
 * 还没读到任何对话时退回上次打开时间，未连接的主机不会全部沉底。
 */
export function projectRecency(projects: readonly Project[], lists: Iterable<ThreadListLike>): Map<string, number> {
  const latest = new Map<string, number>()
  for (const list of lists) {
    for (const [path, time] of latestByPath(list)) {
      const key = `${list.targetId}\n${path}`
      if (time > (latest.get(key) ?? 0)) latest.set(key, time)
    }
  }
  return new Map(projects.map((project) => [
    project.id, latest.get(`${project.targetId}\n${projectPathKey(project.path)}`) ?? project.lastOpenedAt,
  ]))
}

export function sortByRecency(projects: readonly Project[], recency: ReadonlyMap<string, number>, pinned: readonly string[]): Project[] {
  return sortProjectsByRecency(projects, recency, pinned, (project) => project.id)
}
