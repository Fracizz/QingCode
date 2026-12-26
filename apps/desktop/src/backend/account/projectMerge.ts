// 项目归位的三方合并（T61 §5）：上次同步快照为基准，本机列表与节点列表各为一方。纯函数，不含 IO。
// 每台电脑各管各的列表：机器自己的电脑（owner）决定节点表里有哪些项目，别的电脑移除、隐藏和分组只改自己的列表。
import type { NodeProject, NodeProjectOp } from '@qn/protocol'
import type { AccountMachineProjects, Project } from '../../shared/backendApi'
import { comparablePath, isPathWithin, normalizeProjects } from '../projectStore'

/** 与节点表同形的项目视图（不含各端自己的 id），项目组归属用组目录表示。 */
export type ProjectView = Omit<NodeProject, 'id'>

/**
 * 快照条目记录上次同步时节点侧的内容，以及节点已经知道的本机信任值。
 * 两者分开记：节点可能不接受本机提交的信任，别处的信任也不会写进本机。
 */
export type SnapshotEntry = ProjectView & {
  localTrusted: boolean
  /** 不在本机列表里：在本机移除过，或还没有添加。之后不会自动出现 */
  absent?: true
  /** 节点表里已经没有，本机仍可继续使用或记着移除过 */
  gone?: true
}

/** 上次同步时两边都有，才能当作比较两端改动的基准。 */
const basisOf = (entry: SnapshotEntry | undefined): SnapshotEntry | undefined =>
  entry && !entry.absent && !entry.gone ? entry : undefined

export const keyOf = (path: string): string => comparablePath(path)
export const projectKeys = (paths: readonly string[]): Set<string> => new Set(paths.map(keyOf))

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
    ...(input.addedFromMobile === true ? { addedFromMobile: true } : {}),
    ...(input.trusted && input.trustedFromMobile ? { trustedFromMobile: true } : {}),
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

/** 别的电脑不改节点上的隐藏状态和项目组。 */
function keepShared(merged: ProjectView, remote: ProjectView | undefined): ProjectView {
  return view({ ...merged, hidden: remote?.hidden, ...(remote ? { group: remote.group, groupPath: remote.groupPath } : {}) })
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
  // 别处撤销过信任时不再推回去。
  if (base?.trusted && !remote.trusted) return false
  if (base && local.trusted !== base.localTrusted) return local.trusted
  // 这里只处理本机和 SSH 管理连接。多电脑账户也能补写已确认的信任，项目列表归属只控制列表合并。
  return remote.trusted || local.trusted
}

export type PlanInput = {
  base: readonly SnapshotEntry[] | undefined
  local: ReadonlyMap<string, ProjectView>
  remote: readonly ProjectView[]
  /** 直连会话提交的 trusted 会被节点忽略，此时不为信任差异单独发操作。 */
  acceptsTrust: boolean
  /** 本机决定节点表的内容：这是本机自己的节点，或账户里没有别的电脑 */
  owner: boolean
  /** 目录已经不存在的项目，两边都去掉 */
  missing?: ReadonlySet<string>
  /** 用户要从节点表清掉的项目 */
  forget?: ReadonlySet<string>
}

const NONE: ReadonlySet<string> = new Set()

/** 只剩一边还有的项目。目录可能已经删掉（例如清理了独立工作区），由调用方确认。 */
export function oneSidedProjects({ base, local, remote, owner }: Pick<PlanInput, 'base' | 'local' | 'remote' | 'owner'>): string[] {
  const remotes = remoteProjectViews(remote)
  return [...baseViews(base)].flatMap(([key, entry]) => basisOf(entry) &&
    (local.has(key) ? !remotes.has(key) : !owner && remotes.has(key)) ? [entry.path] : [])
}

export function planProjectOps({ base, local, remote, acceptsTrust, owner, missing = NONE, forget = NONE }: PlanInput): NodeProjectOp[] {
  const bases = baseViews(base)
  const remotes = remoteProjectViews(remote)
  const removes: NodeProjectOp[] = []
  const upserts: NodeProjectOp[] = []
  for (const key of new Set([...local.keys(), ...remotes.keys()])) {
    const entry = bases.get(key)
    const before = basisOf(entry)
    const mine = local.get(key)
    const theirs = remotes.get(key)
    if (mine && theirs) {
      const both = mergeBoth(before, mine, theirs)
      const merged = owner ? both : keepShared(both, theirs)
      const trusted = acceptsTrust ? nodeTrust(before, mine, theirs) : theirs.trusted
      if (modified(merged, theirs) || merged.lastOpenedAt > theirs.lastOpenedAt || trusted !== theirs.trusted) {
        upserts.push({ op: 'upsert', project: { ...merged, path: theirs.path, trusted } })
      }
    } else if (mine) {
      // 新增的写给节点。节点删掉的，机器自己的电脑还在用就补回去，别的电脑只留在自己的列表里。
      if (!entry || entry.absent) upserts.push({ op: 'upsert', project: owner ? mine : keepShared(mine, undefined) })
      else if (owner && !missing.has(key)) upserts.push({ op: 'upsert', project: mine })
    } else if (theirs && (forget.has(key) || missing.has(key) || (owner && before))) {
      removes.push({ op: 'remove', path: theirs.path })
    }
  }
  // 项目组要先于成员写入。
  upserts.sort((a, b) => Number(b.op === 'upsert' && b.project.group === true) - Number(a.op === 'upsert' && a.project.group === true))
  return [...removes, ...upserts]
}

/** 那台机器上有、本机没有添加的项目。成员跟随项目组，组已在本机时单独列出。 */
export function availableProjects(entries: readonly SnapshotEntry[]): AccountMachineProjects['available'] {
  const absent = entries.filter((entry) => entry.absent && !entry.gone)
  const groups = new Set(absent.filter((entry) => entry.group).map((entry) => keyOf(entry.path)))
  const inGroup = (entry: SnapshotEntry) => entry.groupPath !== undefined && groups.has(keyOf(entry.groupPath))
  return absent.filter((entry) => !inGroup(entry)).map((entry) => ({
    path: entry.path, name: entry.name,
    ...(entry.hidden ? { hidden: true } : {}),
    ...(entry.group ? { count: absent.filter((item) => item.groupPath !== undefined && keyOf(item.groupPath) === keyOf(entry.path)).length } : {}),
  })).sort((a, b) => a.name.localeCompare(b.name))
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
  owner: boolean
  /** 独立 SSH 节点的登记电脑也接收手机确认，不因此获得整个项目表的管理权。 */
  receiveMobileProjects?: boolean
  /** 节点上新出现的项目是否直接加到本机 */
  addNew: boolean
  /** 用户选择添加的项目，移除过的也重新出现 */
  adopt?: ReadonlySet<string>
  missing?: ReadonlySet<string>
  createId(): string
}

export type ReconcileResult = {
  projects: Project[]
  snapshot: SnapshotEntry[]
  /** 目录已不存在而从本机去掉的项目 */
  removed: Project[]
  /** 信任被撤销的本机项目 */
  revoked: Project[]
}

export function reconcileProjects(input: ReconcileInput): ReconcileResult {
  const { targetId, projects, planned, acceptsTrust, owner, addNew, adopt = NONE, missing = NONE } = input
  const receiveMobileProjects = owner || input.receiveMobileProjects === true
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
  for (const key of new Set([...current.keys(), ...remotes.keys(), ...planned.keys(), ...bases.keys()])) {
    const entry = bases.get(key)
    const before = basisOf(entry)
    const sent = planned.get(key)
    const now = current.get(key)
    const theirs = remotes.get(key)
    // 同步期间本机删掉的保持删除，下一轮再决定要不要告诉节点。
    const deletedMeanwhile = sent !== undefined && now === undefined
    let final: ProjectView | undefined
    if (now && theirs) {
      const merged: ProjectView = { ...theirs, path: now.path, lastOpenedAt: Math.max(now.lastOpenedAt, theirs.lastOpenedAt) }
      if (!owner) {
        merged.hidden = now.hidden
        // 分组跟随机器自己的电脑，但那边没有变化时保留本机的安排。
        const joins = theirs.groupPath !== undefined && adopt.has(keyOf(theirs.groupPath))
        if (before ? sameField('group', theirs, before) : !theirs.group) merged.group = now.group
        if (!joins && (before ? sameField('groupPath', theirs, before) : theirs.groupPath === undefined)) merged.groupPath = now.groupPath
      }
      for (const field of FIELDS) {
        if (sent && !sameField(field, now, sent)) Object.assign(merged, { [field]: now[field] })
      }
      const revoke = before?.trusted === true && !theirs.trusted && now.trusted
      if (revoke) revokedKeys.add(key)
      // 只接收手机明确确认的信任，同时保留电脑上尚未同步的选择。
      const trustChangedHere = !sent || sent.trusted !== now.trusted || (before && before.localTrusted !== now.trusted)
      const trustedOnPhone = receiveMobileProjects && theirs.trusted === true && theirs.trustedFromMobile === true && !trustChangedHere
      final = view({ ...merged, trusted: (now.trusted || trustedOnPhone) && !revoke })
    } else if (now) {
      // 节点表里没有的继续留在本机，目录也没了才去掉。
      if (before && missing.has(key) && sent && !modified(now, sent)) removedKeys.add(key)
      else final = now
    } else if (theirs && !deletedMeanwhile) {
      // 手机在这个节点确认过新增，所属电脑接收同一条记录和信任选择。
      if (receiveMobileProjects && ((theirs.addedFromMobile && (!entry?.addedFromMobile || entry.gone)) ||
          (theirs.trustedFromMobile && (!entry?.trustedFromMobile || entry.gone)))) final = theirs
      else if (adopt.has(key)) final = view({ ...theirs, trusted: false, hidden: false })
      else if (!entry && addNew) final = view({ ...theirs, trusted: false })
    }
    if (final) results.set(key, final)
    if (!theirs) {
      // 记住移除过的和节点已经没有的项目，节点上再出现同一个目录时不会自动冒出来。
      if (entry && !missing.has(key) && (now ? !entry.absent : !owner)) {
        const { absent: _absent, ...rest } = entry
        snapshot.push({ ...rest, ...(now ? {} : { absent: true as const }), gone: true })
      }
    } else {
      // 直连也能接收手机确认的信任。记住两端已一致，避免下次同步覆盖电脑刚撤销的信任。
      const receivedMobileTrust = receiveMobileProjects && theirs.trustedFromMobile && final?.trusted
      snapshot.push({
        ...theirs,
        // 机器自己的电脑在同步期间移除的，下一轮还要告诉节点，先不算「移除过」。
        ...(!final && !(owner && deletedMeanwhile) ? { absent: true as const } : {}),
        localTrusted: !acceptsTrust ? !!receivedMobileTrust || before?.localTrusted === true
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
