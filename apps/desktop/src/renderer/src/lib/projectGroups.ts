import type { FsRepoScan } from '@qn/protocol'
import type { Project } from '../../../shared/backendApi'
import { detectPathStyle, isSamePath, isWithinPath, parentPath } from '../features/explorer/treeModel'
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

/**
 * 用已有项目组成项目组时的组目录：所选路径最近的公共父目录（可能就是某个所选项目本身，
 * 由调用方按包含关系拒绝）。跨盘符等没有公共目录时返回 null。
 */
export function commonParentPath(paths: readonly string[]): string | null {
  const first = paths[0]
  if (first === undefined) return null
  const style = detectPathStyle(first)
  let candidate = first
  for (;;) {
    if (paths.every((path) => isSamePath(path, candidate, style) || isWithinPath(path, candidate, style))) return candidate
    // `/D:` 已是盘符根，再往上的 `/` 在 Windows 主机上不是有效目录。
    if (/^\/[a-z]:$/i.test(candidate)) return null
    const parent = parentPath(candidate, style)
    if (isSamePath(parent, candidate, style)) return null
    candidate = parent
  }
}

export type ProjectGroupDraft =
  | { ok: true; path: string; broad: boolean }
  | { ok: false; reason: 'tooFew' | 'noCommonParent' | 'nested' }

/** 组目录过大时提示：对话以组目录为工作目录，盘符根、主目录一类会把无关文件也交给 Agent。 */
export function isBroadGroupPath(path: string): boolean {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean)
  if (detectPathStyle(path) === 'windows') {
    return parts.length <= 1 || (parts[1]?.toLowerCase() === 'users' && parts.length <= 3)
  }
  return parts.length <= 1 || (['home', 'users'].includes(parts[0]!.toLowerCase()) && parts.length <= 2)
}

/** 校验所选项目能否组成项目组，并给出组目录。 */
export function projectGroupDraft(paths: readonly string[]): ProjectGroupDraft {
  if (paths.length < 2) return { ok: false, reason: 'tooFew' }
  const path = commonParentPath(paths)
  if (!path) return { ok: false, reason: 'noCommonParent' }
  if (paths.some((item) => isSamePath(item, path))) return { ok: false, reason: 'nested' }
  return { ok: true, path, broad: isBroadGroupPath(path) }
}
