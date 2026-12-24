import type { Project } from '../../../../shared/backendApi'
import { call } from '../../lib/backend'
import { useTargets } from '../../store/targets'
import { serverCall } from '../workspace/serverCall'
import { repoIdentities } from './repoIdentity'

export type RelatedProject = { project: Project; ready: boolean }
export type RelatedProjects = { related: RelatedProject[]; others: Project[]; hasIdentity: boolean }

// 记住上次读到的仓库身份，主机离线时仍能认出同一仓库。地址不含凭据。
const CACHE_KEY = 'qn.projects.repoIdentities'
const READ_CONCURRENCY = 6
const cacheKey = ({ targetId, path }: Pick<Project, 'targetId' | 'path'>) => JSON.stringify([targetId, path])

function readCache(): Record<string, string[]> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(CACHE_KEY) ?? '{}')
    if (!value || typeof value !== 'object') return {}
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string[]] =>
      Array.isArray(entry[1]) && entry[1].every((item) => typeof item === 'string')))
  } catch {
    return {}
  }
}

async function readIdentity(project: Project, cached: string[] | undefined): Promise<string[]> {
  try {
    return repoIdentities((await serverCall(project.targetId, 'git.remotes', { cwd: project.path })).remotes)
  } catch (error) {
    // 目录不再是仓库时清掉旧记录，连接波动时沿用。
    return (error as { code?: unknown })?.code === 'not_repo' ? [] : cached ?? []
  }
}

/** 找出其他主机上与 source 同一仓库的项目；others 是其余可以接收对话的项目。 */
export async function findRelatedProjects(source: Project, signal: AbortSignal): Promise<RelatedProjects> {
  const projects = await call('projects.list', {})
  const { targets, states } = useTargets.getState()
  const enabled = new Set(targets.filter((target) => target.kind === 'local' || target.enabled !== false).map(({ id }) => id))
  const ready = (targetId: string) => states[targetId]?.state === 'ready'
  const candidates = projects.filter((project) => project.targetId !== source.targetId && !project.hidden && enabled.has(project.targetId))
  const cache = readCache()
  const identities = new Map<string, string[]>()

  const queue = [source, ...candidates]
  let next = 0
  const worker = async () => {
    while (next < queue.length && !signal.aborted) {
      const project = queue[next++]!
      const key = cacheKey(project)
      identities.set(key, ready(project.targetId) ? await readIdentity(project, cache[key]) : cache[key] ?? [])
    }
  }
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, queue.length) }, worker))
  signal.throwIfAborted()

  // 已移除的项目不再保留记录。
  const known = new Set(projects.map(cacheKey))
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(Object.fromEntries(
      Object.entries({ ...cache, ...Object.fromEntries(identities) }).filter(([key, value]) => known.has(key) && value.length > 0))))
  } catch {
    // 存储不可用时，离线主机上的项目暂时认不出来。
  }

  const own = new Set(identities.get(cacheKey(source)))
  const same = (project: Project) => identities.get(cacheKey(project))?.some((item) => own.has(item)) ?? false
  return {
    related: candidates.filter(same).map((project) => ({ project, ready: ready(project.targetId) }))
      .sort((a, b) => Number(b.ready) - Number(a.ready) || b.project.lastOpenedAt - a.project.lastOpenedAt),
    others: candidates.filter((project) => !same(project) && ready(project.targetId))
      .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt),
    hasIdentity: own.size > 0,
  }
}
