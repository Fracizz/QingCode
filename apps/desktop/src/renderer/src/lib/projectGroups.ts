import type { FsRepoScan } from '@qn/protocol'
import type { Project } from '../../../shared/backendApi'
import { serverCall } from '../features/workspace/serverCall'

/** 扫描失败（旧 daemon 没有该方法、目标未连接、无权限）时返回 null，调用方按普通项目处理。 */
export async function scanProjectRepos(targetId: string, path: string): Promise<FsRepoScan | null> {
  try {
    const result = await serverCall(targetId, 'fs.findRepos', { path })
    // 结构不对时同样视为不支持，避免把异常结果当成仓库列表。
    return result && typeof result.path === 'string' && Array.isArray(result.repos) ? result : null
  } catch {
    return null
  }
}

/** 成员按名称排序，组内不参与手动拖动排序。 */
function byName(a: Project, b: Project): number {
  return a.name.localeCompare(b.name) || a.path.localeCompare(b.path)
}

/**
 * 侧栏分组：可见项目组下的成员不在顶层出现，项目组被隐藏或不在列表里时成员回到顶层。
 * 顶层保持传入顺序。
 */
export function splitProjectGroups(projects: readonly Project[]): {
  topLevel: Project[]
  membersOf: ReadonlyMap<string, Project[]>
} {
  const groupIds = new Set(projects.filter((project) => project.group).map(({ id }) => id))
  const membersOf = new Map<string, Project[]>()
  const topLevel: Project[] = []
  for (const project of projects) {
    if (project.groupId && groupIds.has(project.groupId)) {
      const members = membersOf.get(project.groupId) ?? []
      members.push(project)
      membersOf.set(project.groupId, members)
    } else {
      topLevel.push(project)
    }
  }
  for (const members of membersOf.values()) members.sort(byName)
  return { topLevel, membersOf }
}
