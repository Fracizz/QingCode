// 项目归位的三方合并（T61 §5）：上次同步快照为基准，本机列表与节点列表各为一方。纯函数，不含 IO。
import type { NodeProject, NodeProjectOp } from '@qn/protocol'
import type { Project } from '../../shared/backendApi'
import { comparablePath, isPathWithin, normalizeProjects } from '../projectStore'

/** 与节点表同形的项目视图（不含各端自己的 id），项目组归属用组目录表示。 */
export type ProjectView = Omit<NodeProject, 'id'>

/**
 * 快照条目记录上次同步时节点侧的内容，以及节点已经知道的本机信任值。
 * 两者分开记：节点可能不接受本机提交的信任，别处的信任也不会写进本机。
 */
export type SnapshotEntry = ProjectView & { localTrusted: boolean }

const keyOf = (path: string): string => comparablePath(path)

const dirsKey = (dirs: readonly string[] | undefined): string =>
  JSON.stringify([...new Set((dirs ?? []).map(keyOf))].sort())

type Field = 'name' | 'hidden' | 'group' | 'groupPath' | 'extraDirs'
const FIELDS: readonly Field[] = ['name', 'hidden', 'group', 'groupPath', 'extraDirs']

function sameField(field: Field, a: ProjectView, b: ProjectView): boolean {
  switch (field) {
    case 'name': return a.name === b.name
    case 'hidden': return (a.hidden === true) === (b.hidden === true)
    case 'group': return (a.group === true) === (b.group === true)
    case 'groupPath': return (a.groupPath === undefined ? '' : keyOf(a.groupPath)) === (b.groupPath === undefined ? '' : keyOf(b.groupPath))
    case 'extraDirs': return dirsKey(a.extraDirs) === dirsKey(b.extraDirs)
  }
}

/** 最近打开时间每次切换项目都会变，不算「修改过」，否则删除永远传不出去。 */
const modified = (a: ProjectView, b: ProjectView): boolean => FIELDS.some((field) => !sameField(field, a, b))

function view(input: ProjectView): ProjectView {
  return {
    path: input.path,
    name: input.name,
    trusted: input.trusted === true,
    ...(input.hidden === true ? { hidden: true } : {}),
    ...(input.group === true ? { group: true } : {}),
    ...(input.groupPath !== undefined ? { groupPath: input.groupPath } : {}),
    ...(input.extraDirs && input.extraDirs.length > 0 ? { extraDirs: [...input.extraDirs] } : {}),
    lastOpenedAt: input.lastOpenedAt,
  }
}

/** 本机项目列表中属于某目标的部分，按归一路径索引；大小写重复的只取第一条。 */
export function localProjectViews(projects: readonly Project[], targetId: string): Map<string, ProjectView> {
  const own = projects.filter((project) => project.targetId === targetId)
  const groups = new Map(own.filter((project) => project.group).map((project) => [project.id, project.path]))
  const views = new Map<string, ProjectView>()
  for (const project of own) {
    const key = keyOf(project.path)
    if (views.has(key)) continue
    const groupPath = project.groupId ? groups.get(project.groupId) : undefined
    views.set(key, view({
      path: project.path, name: project.name, trusted: project.trusted, hidden: project.hidden,
      group: project.group, groupPath, extraDirs: project.extraDirs, lastOpenedAt: project.lastOpenedAt,
    }))
  }
  return views
}

/** 节点列表去重，并丢弃指向不存在项目组的归属，与本机的校验规则一致。 */
export function remoteProjectViews(remote: readonly ProjectView[]): Map<string, ProjectView> {
  const views = new Map<string, ProjectView>()
  for (const item of remote) {
    const key = keyOf(item.path)
    if (!views.has(key)) views.set(key, view(item))
  }
  for (const [key, item] of views) {
    if (item.groupPath === undefined) continue
    const group = views.get(keyOf(item.groupPath))
    if (item.group || !group?.group || !isPathWithin(group.path, item.path)) {
      const { groupPath: _groupPath, ...rest } = item
      views.set(key, rest)
    }
  }
  return views
}

function baseViews(base: readonly SnapshotEntry[] | undefined): Map<string, SnapshotEntry> {
  return new Map((base ?? []).map((entry) => [keyOf(entry.path), entry]))
}

/** 三方合并同一项目的两端内容；节点侧为权威，本机相对基准改过的字段优先。 */
function mergeBoth(base: SnapshotEntry | undefined, local: ProjectView, remote: ProjectView): ProjectView {
  const merged: ProjectView = { ...remote, lastOpenedAt: Math.max(local.lastOpenedAt, remote.lastOpenedAt) }
  if (base) {
    for (const field of FIELDS) {
      if (field !== 'extraDirs' && !sameField(field, local, base)) Object.assign(merged, { [field]: local[field] })
    }
    // 附加目录按集合合并，两端各自的增删都保留。
    const baseKeys = new Set((base.extraDirs ?? []).map(keyOf))
    const localKeys = new Set((local.extraDirs ?? []).map(keyOf))
    const dirs = (remote.extraDirs ?? []).filter((dir) => localKeys.has(keyOf(dir)) || !baseKeys.has(keyOf(dir)))
    const present = new Set(dirs.map(keyOf))
    for (const dir of local.extraDirs ?? []) {
      if (!baseKeys.has(keyOf(dir)) && !present.has(keyOf(dir))) dirs.push(dir)
    }
    if (!sameField('extraDirs', local, base)) merged.extraDirs = dirs
  } else {
    // 首次同步：节点为准，节点缺的项目组信息与附加目录由本机补上。
    merged.group = remote.group || local.group
    merged.groupPath = remote.groupPath ?? local.groupPath
    merged.extraDirs = remote.extraDirs ?? local.extraDirs
  }
  return view(merged)
}

/** 提交给节点的信任值。拿不准时保持节点现值或偏向不信任。 */
function nodeTrust(base: SnapshotEntry | undefined, local: ProjectView, remote: ProjectView): boolean {
  if (!base) return remote.trusted
  // 别处撤销过信任时不再推回去。
  if (base.trusted && !remote.trusted) return false
  return local.trusted !== base.localTrusted ? local.trusted : remote.trusted
}

export type PlanInput = {
  base: readonly SnapshotEntry[] | undefined
  local: ReadonlyMap<string, ProjectView>
  remote: readonly ProjectView[]
  /** 直连会话提交的 trusted 会被节点忽略，此时不为信任差异单独发操作。 */
  acceptsTrust: boolean
}

export function planProjectOps({ base, local, remote, acceptsTrust }: PlanInput): NodeProjectOp[] {
  const bases = baseViews(base)
  const remotes = remoteProjectViews(remote)
  const removes: NodeProjectOp[] = []
  const upserts: NodeProjectOp[] = []
  for (const key of new Set([...local.keys(), ...remotes.keys()])) {
    const before = bases.get(key)
    const mine = local.get(key)
    const theirs = remotes.get(key)
    if (mine && theirs) {
      const merged = mergeBoth(before, mine, theirs)
      const trusted = acceptsTrust ? nodeTrust(before, mine, theirs) : theirs.trusted
      if (modified(merged, theirs) || merged.lastOpenedAt > theirs.lastOpenedAt || trusted !== theirs.trusted) {
        upserts.push({ op: 'upsert', project: { ...merged, path: theirs.path, trusted } })
      }
    } else if (mine) {
      // 节点删过且本机没有改动时跟随删除，其余（新增、删除与修改冲突）以本机为准写回。
      if (!before || modified(mine, before)) upserts.push({ op: 'upsert', project: mine })
    } else if (theirs && before && !modified(theirs, before)) {
      removes.push({ op: 'remove', path: theirs.path })
    }
  }
  // 项目组要先于成员写入。
  upserts.sort((a, b) => Number(b.op === 'upsert' && b.project.group === true) - Number(a.op === 'upsert' && a.project.group === true))
  return [...removes, ...upserts]
}

export type ReconcileInput = {
  targetId: string
  /** 全部目标的项目列表（写入时刻重新读取的值） */
  projects: readonly Project[]
  /** 生成操作时使用的本机视图，用来识别同步期间的本机改动 */
  planned: ReadonlyMap<string, ProjectView>
  base: readonly SnapshotEntry[] | undefined
  /** 节点应用操作后返回的完整列表 */
  remote: readonly ProjectView[]
  acceptsTrust: boolean
  createId(): string
}

export type ReconcileResult = {
  projects: Project[]
  snapshot: SnapshotEntry[]
  /** 因节点侧删除而移除的本机项目 */
  removed: Project[]
  /** 信任被撤销的本机项目 */
  revoked: Project[]
}

export function reconcileProjects(input: ReconcileInput): ReconcileResult {
  const { targetId, projects, planned, acceptsTrust } = input
  const bases = baseViews(input.base)
  const remotes = remoteProjectViews(input.remote)
  const current = localProjectViews(projects, targetId)
  const own = new Map<string, Project>()
  for (const project of projects) {
    if (project.targetId === targetId && !own.has(keyOf(project.path))) own.set(keyOf(project.path), project)
  }

  const removedKeys = new Set<string>()
  const results = new Map<string, ProjectView>()
  const snapshot: SnapshotEntry[] = []
  const revokedKeys = new Set<string>()
  for (const key of new Set([...current.keys(), ...remotes.keys(), ...planned.keys()])) {
    const before = bases.get(key)
    const sent = planned.get(key)
    const now = current.get(key)
    const theirs = remotes.get(key)
    // 同步期间本机删掉的保持删除，下一轮再把删除传给节点。
    const deletedMeanwhile = sent !== undefined && now === undefined
    let final: ProjectView | undefined
    if (now && theirs) {
      const merged: ProjectView = { ...theirs, path: now.path, lastOpenedAt: Math.max(now.lastOpenedAt, theirs.lastOpenedAt) }
      for (const field of FIELDS) {
        if (sent && !sameField(field, now, sent)) Object.assign(merged, { [field]: now[field] })
      }
      // 本机的信任只会被撤销，不会因为别处的信任而提升。
      const revoke = before?.trusted === true && !theirs.trusted && now.trusted
      if (revoke) revokedKeys.add(key)
      final = view({ ...merged, trusted: now.trusted && !revoke })
    } else if (now) {
      // 上次同步过、现在节点没有且本机期间没改：节点侧删除。节点拒收的新项目保留在本机。
      if (before && sent && !modified(now, sent)) removedKeys.add(key)
      else final = now
    } else if (theirs && !deletedMeanwhile) {
      final = view({ ...theirs, trusted: false })
    }
    if (final) results.set(key, final)
    if (theirs) {
      snapshot.push({
        ...theirs,
        // 节点不接受信任时保留「节点已知的值」，换到可写的连接后再补提交。
        localTrusted: !acceptsTrust ? before?.localTrusted ?? false
          : sent && now && sent.trusted !== now.trusted ? sent.trusted : final?.trusted ?? false,
      })
    }
  }

  const removed: Project[] = []
  const revoked: Project[] = []
  const list: Project[] = []
  const written = new Set<string>()
  for (const project of projects) {
    if (project.targetId !== targetId) {
      list.push(project)
      continue
    }
    const key = keyOf(project.path)
    if (removedKeys.has(key)) {
      removed.push(project)
      continue
    }
    const final = results.get(key)
    if (!final || written.has(key)) {
      list.push(project)
      continue
    }
    written.add(key)
    if (revokedKeys.has(key)) revoked.push(project)
    list.push(toProject(final, project.id, targetId, project))
  }
  for (const [key, final] of results) {
    if (!written.has(key) && !own.has(key)) list.push(toProject(final, input.createId(), targetId))
  }

  const groups = new Map(list.filter((project) => project.targetId === targetId && project.group)
    .map((project) => [keyOf(project.path), project.id]))
  const linked = list.map((project) => {
    if (project.targetId !== targetId) return project
    const key = keyOf(project.path)
    const final = results.get(key)
    if (!final || own.get(key)?.id !== project.id && own.has(key)) return project
    const groupId = final.groupPath === undefined ? undefined : groups.get(keyOf(final.groupPath))
    const { groupId: _groupId, ...rest } = project
    return groupId ? { ...rest, groupId } : rest
  })
  return { projects: normalizeProjects(linked), snapshot, removed, revoked }
}

function toProject(final: ProjectView, id: string, targetId: string, previous?: Project): Project {
  return {
    id, targetId, name: final.name, path: previous?.path ?? final.path,
    lastOpenedAt: final.lastOpenedAt, trusted: final.trusted,
    ...(final.hidden ? { hidden: true } : {}),
    ...(previous?.hasSchedules ? { hasSchedules: true } : {}),
    ...(final.group ? { group: true } : {}),
    ...(previous?.groupId ? { groupId: previous.groupId } : {}),
    ...(final.extraDirs ? { extraDirs: [...final.extraDirs] } : {}),
  }
}
