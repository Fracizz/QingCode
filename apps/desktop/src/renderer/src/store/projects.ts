import { projectPathKey, t } from '@qn/codex-client'
import { create } from 'zustand'
import { LOCAL_TARGET, type BackendMethods, type Project, type ProjectGroupImport } from '../../../shared/backendApi'
import { call } from '../lib/backend'
import { friendlyError } from '../lib/errors'
import { moveId, orderByIds as orderProjects, type ListPlacement } from '../lib/listOrder'
import { activeFirst } from '../lib/threads'
import { useCodex } from './codex'
import { useProjectTrust } from './projectTrust'
import { useTargets } from './targets'

export type ProjectPlacement = ListPlacement
/** 保留已保存的 mixed 值，对应「按项目显示」。 */
export type WorkspaceLayout = 'grouped' | 'mixed'

/** 单个目标上的项目列表：侧栏同时铺开多个目标，所以按目标分别缓存。 */
export type ProjectList = {
  projects: Project[]
  loading: boolean
  error: string | null
}

type ProjectTreeState = { projectId: string | null; collapsedIds: string[] }

type ProjectsState = {
  byTarget: Record<string, ProjectList>
  /** 各目标里普通项目的手动排序（含置顶项目原位置，取消置顶时据此恢复）。 */
  orderByTarget: Map<string, string[]>
  mixedOrder: string[]
  /** 各目标上次打开的项目与主动收起的项目，重载后恢复。 */
  treeByTarget: Map<string, ProjectTreeState>
  /** 当前活动目标（与 useTargets.selectedId 同步），下面三个字段是它的列表镜像，供主区直接读取。 */
  targetId: string | null
  projects: Project[]
  loading: boolean
  error: string | null
  /** 当前打开的项目，只会属于活动目标。 */
  selectedId: string | null
  load: (targetId: string) => Promise<void>
  /** 重新加载所有已加载过的目标（导入旧版数据后用）。 */
  reloadAll: () => Promise<void>
  setActiveTarget: (targetId: string) => void
  select: (project: Project) => Promise<void>
  setExpanded: (project: Project, expanded: boolean) => void
  setVisibleProjectsExpanded: (targetIds: readonly string[], expanded: boolean) => void
  /** 收起某个目标下所有项目的会话列表。 */
  collapseAll: (targetId: string) => Promise<void>
  /** trusted 为用户在信任确认框里的选择，省略时沿用已保存的状态。 */
  add: (targetId: string, path: string, trusted?: boolean, name?: string) => Promise<Project | null>
  /** 把父目录保存为项目组并加入所选子目录，返回项目组。 */
  importGroup: (input: ProjectGroupImport) => Promise<Project | null>
  /** 批量添加本机目录并打开第一个，返回打开的项目。 */
  addLocal: (projects: BackendMethods['projects.addLocal']['params']['projects'], trusted: boolean) => Promise<Project | null>
  /** 把成员移出项目组，回到顶层显示。 */
  leaveGroup: (project: Project) => Promise<void>
  setTrusted: (project: Project, trusted: boolean) => Promise<void>
  remove: (id: string) => Promise<void>
  /** 批量移除项目，单个失败不影响其余项目；返回各失败项目的原因。 */
  removeMany: (ids: readonly string[]) => Promise<Map<string, string>>
  rename: (project: Project, name: string) => Promise<void>
  /** 保存附加目录，成功返回 true；失败时在项目列表显示错误。 */
  setExtraDirs: (project: Project, extraDirs: string[]) => Promise<boolean>
  pinned: string[]
  togglePin: (id: string) => void
  /** 隐藏项目：写入后端 projects.json，电脑侧栏与手机端都不显示，记录与会话保留。 */
  setHidden: (project: Project, hidden: boolean) => Promise<void>
  /** 批量隐藏或恢复显示，单个失败不影响其余项目；返回各失败项目的原因。 */
  setHiddenMany: (projects: readonly Project[], hidden: boolean) => Promise<Map<string, string>>
  move: (id: string, anchorId: string, placement: ProjectPlacement) => void
  /** 把某个目标的普通项目按最近打开时间重排（置顶组保持手动顺序）。 */
  sortByRecent: (targetId: string) => void
  moveMixed: (id: string, anchorId: string, placement: ProjectPlacement) => void
  sortMixedByRecent: (targetId?: string) => void
  /** 把当前显示的顺序（如最近更新排序）写成手动顺序；targetId 为 null 时写入按项目显示的混合顺序。 */
  adoptOrder: (targetId: string | null, ids: readonly string[]) => void
}

// 项目置顶、排序与展开状态只是本机显示偏好，不进后端。
const PIN_KEY = 'qn.projects.pinned'
const MIXED_ORDER_KEY = 'qn.projects.mixedOrder'
const orderKey = (targetId: string) => `qn.projects.order.${targetId}`
const treeKey = (targetId: string) => `qn.projects.tree.${targetId}`
const EMPTY: ProjectList = { projects: [], loading: false, error: null }
// 每个目标各自计数，迟到的旧列表响应不能覆盖新结果。
const loadRevisions = new Map<string, number>()

function readTree(targetId: string): ProjectTreeState | undefined {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(treeKey(targetId)) ?? 'null')
    if (value && typeof value === 'object' && 'projectId' in value
      && (typeof value.projectId === 'string' || value.projectId === null)) {
      const { projectId } = value
      if ('collapsedIds' in value && Array.isArray(value.collapsedIds)) {
        return { projectId, collapsedIds: value.collapsedIds.filter((id): id is string => typeof id === 'string') }
      }
      if ('expandedIds' in value && Array.isArray(value.expandedIds)) {
        // 旧记录只能判断当前项目是否收起，其他项目按新默认展开。
        return { projectId, collapsedIds: projectId && !value.expandedIds.includes(projectId) ? [projectId] : [] }
      }
      // 旧版每个目标只保存了当前项目的折叠状态。
      if (projectId && 'collapsed' in value && typeof value.collapsed === 'boolean') {
        return { projectId, collapsedIds: value.collapsed ? [projectId] : [] }
      }
    }
  } catch {
    // 存储不可用时仍可手动展开项目。
  }
}

function rememberTree(trees: Map<string, ProjectTreeState>, targetId: string, tree?: ProjectTreeState) {
  const next = new Map(trees)
  if (tree) next.set(targetId, tree)
  else next.delete(targetId)
  try {
    if (tree) localStorage.setItem(treeKey(targetId), JSON.stringify(tree))
    else localStorage.removeItem(treeKey(targetId))
  } catch {
    // 存储不可用时仍保留本次运行的展开状态。
  }
  return next
}

function readIds(key: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

function writeIds(key: string, ids: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(ids))
  } catch {
    // 存储不可用时保留本次运行的顺序。
  }
}

function rememberOrder(orders: Map<string, string[]>, targetId: string, order: string[]): Map<string, string[]> {
  const previous = orders.get(targetId)
  if (previous?.length === order.length && previous.every((id, index) => id === order[index])) return orders
  writeIds(orderKey(targetId), order)
  return new Map(orders).set(targetId, order)
}

/** 读某个目标的项目列表（未加载时返回同一个空列表，引用稳定）。 */
export function projectListOf(state: Pick<ProjectsState, 'byTarget'>, targetId: string): ProjectList {
  return state.byTarget[targetId] ?? EMPTY
}

export function mixedProjectsOf(state: Pick<ProjectsState, 'byTarget' | 'mixedOrder' | 'pinned'>, targetIds: readonly string[]): Project[] {
  const projects = targetIds.flatMap((id) => projectListOf(state, id).projects)
  const pinned = new Set(state.pinned)
  return activeFirst(orderProjects(projects, state.mixedOrder), ({ id }) => pinned.has(id))
}

function mixedOrderWithLoadedProjects(state: ProjectsState, projects: readonly Project[]): string[] {
  // 保留暂时未加载或未显示的项目位置，新项目追加到各自分组末尾。
  const saved = new Set(state.mixedOrder)
  return [...state.mixedOrder, ...projects.filter(({ id }) => !saved.has(id)).map(({ id }) => id)]
}

/** 用 sequence 依次替换 order 中属于 sequence 的位置，其余项目（隐藏、未加载）保持原位。 */
export function adoptSubsetOrder(order: readonly string[], sequence: readonly string[]): string[] {
  const present = new Set(order)
  const next = sequence.filter((id) => present.has(id))
  const ids = new Set(next)
  let index = 0
  return order.map((id) => ids.has(id) ? next[index++]! : id)
}

function rememberMixedOrder(mixedOrder: string[]) {
  writeIds(MIXED_ORDER_KEY, mixedOrder)
  return { mixedOrder }
}

type Patch = Partial<Pick<ProjectsState, 'byTarget' | 'orderByTarget' | 'mixedOrder' | 'treeByTarget' | 'targetId' | 'selectedId' | 'pinned'>>

/** 写入 byTarget / 活动目标后，同步活动目标的镜像字段。 */
function withMirror(state: ProjectsState, patch: Patch): Partial<ProjectsState> {
  const byTarget = patch.byTarget ?? state.byTarget
  const targetId = patch.targetId !== undefined ? patch.targetId : state.targetId
  const list = targetId ? byTarget[targetId] ?? EMPTY : EMPTY
  return { ...patch, projects: list.projects, loading: list.loading, error: list.error }
}

function updateList(state: ProjectsState, targetId: string, update: (list: ProjectList) => ProjectList): Patch {
  return { byTarget: { ...state.byTarget, [targetId]: update(state.byTarget[targetId] ?? EMPTY) } }
}

function targetOfProject(state: ProjectsState, id: string): string | undefined {
  return Object.entries(state.byTarget).find(([, list]) => list.projects.some((item) => item.id === id))?.[0]
}

/** 去掉已删除项目的折叠记录；当前项目已不存在时清空它。 */
function pruneTree(trees: Map<string, ProjectTreeState>, targetId: string, projects: Project[]) {
  const saved = trees.get(targetId) ?? readTree(targetId)
  if (!saved) return trees
  const existingIds = new Set(projects.map(({ id }) => id))
  const collapsedIds = saved.collapsedIds.filter((id) => existingIds.has(id))
  const projectId = saved.projectId && existingIds.has(saved.projectId) ? saved.projectId : null
  if (!projectId && !collapsedIds.length) return rememberTree(trees, targetId)
  if (projectId !== saved.projectId || collapsedIds.length !== saved.collapsedIds.length) {
    return rememberTree(trees, targetId, { projectId, collapsedIds })
  }
  return trees.has(targetId) ? trees : new Map(trees).set(targetId, saved)
}

export const useProjects = create<ProjectsState>((set, get) => {
  const patch = (fn: (state: ProjectsState) => Patch) => set((state) => withMirror(state, fn(state)))
  // 保存只回写字段，不重新排序：打开项目不应打乱用户拖好的顺序。
  const replaceProject = (saved: Project, fields: (saved: Project, item: Project) => Project) =>
    patch((state) =>
      updateList(state, saved.targetId, (list) => ({
        ...list,
        projects: list.projects.map((item) => (item.id === saved.id ? fields(saved, item) : item)),
      })),
    )
  const setError = (targetId: string, error: string) =>
    patch((state) => updateList(state, targetId, (list) => ({ ...list, error })))

  const activate = (project: Project) => {
    patch((state) => {
      const { id, targetId } = project
      const collapsedIds = state.treeByTarget.get(targetId)?.collapsedIds ?? readTree(targetId)?.collapsedIds ?? []
      return {
        targetId,
        selectedId: id,
        ...updateList(state, targetId, (list) => ({ ...list, error: null })),
        treeByTarget: rememberTree(state.treeByTarget, targetId, {
          projectId: id,
          // 成员显示在项目组的折叠区里，打开成员时一并展开所属项目组。
          collapsedIds: collapsedIds.filter((item) => item !== id && item !== project.groupId),
        }),
      }
    })
    useCodex.getState().setContext(project.targetId, project.path, true)
  }

  /** 后端已移除项目，刷新失败时侧栏也不能保留旧记录与信任状态。 */
  const forgetProject = (id: string, targetId: string | null) => {
    const wasSelected = get().selectedId === id
    patch((state) => {
      const change: Patch = state.mixedOrder.includes(id)
        ? rememberMixedOrder(state.mixedOrder.filter((item) => item !== id))
        : {}
      if (state.pinned.includes(id)) {
        change.pinned = state.pinned.filter((item) => item !== id)
        writeIds(PIN_KEY, change.pinned)
      }
      if (targetId) {
        const list = projectListOf(state, targetId)
        const projects = list.projects.filter((item) => item.id !== id)
        Object.assign(change, updateList(state, targetId, () => ({ ...list, projects })), {
          treeByTarget: pruneTree(state.treeByTarget, targetId, projects),
        })
      }
      if (wasSelected) change.selectedId = null
      return change
    })
    if (wasSelected) useCodex.getState().setContext(targetId, null)
    if (targetId) useProjectTrust.getState().setTargetProjects(targetId, projectListOf(get(), targetId).projects)
  }

  /** 活动目标还没打开项目时，恢复它上次打开的项目（不刷新 lastOpenedAt）。 */
  const restoreSelection = (targetId: string) => {
    const state = get()
    if (state.targetId !== targetId || state.selectedId !== null) return
    const projects = projectListOf(state, targetId).projects
    const chat = useCodex.getState()
    // 切目标时已按会话目录打开了该目标上的对话（定时任务记录、独立工作区等），恢复上次项目会把刚打开的会话换成草稿；
    // 此时只在该目录正是某个项目时选中它，其余保持原上下文。
    if (chat.currentTargetId === targetId && chat.currentCwd) {
      const key = projectPathKey(chat.currentCwd)
      const current = projects.find(({ path }) => projectPathKey(path) === key)
      if (current) patch(() => ({ selectedId: current.id }))
      return
    }
    const projectId = state.treeByTarget.get(targetId)?.projectId
    const project = projects.find(({ id }) => id === projectId)
    if (!project) return
    patch(() => ({ selectedId: project.id }))
    if (chat.currentTargetId !== targetId || chat.currentCwd !== project.path) {
      chat.setContext(targetId, project.path, useTargets.getState().states[targetId]?.state === 'ready')
    }
  }

  return {
    byTarget: {},
    orderByTarget: new Map(),
    mixedOrder: readIds(MIXED_ORDER_KEY),
    treeByTarget: new Map(),
    targetId: null,
    projects: [],
    loading: false,
    error: null,
    selectedId: null,
    pinned: readIds(PIN_KEY),

    load: async (targetId) => {
      const revision = (loadRevisions.get(targetId) ?? 0) + 1
      loadRevisions.set(targetId, revision)
      patch((state) => updateList(state, targetId, (list) => ({ ...list, loading: true, error: null })))
      try {
        const projects = await call('projects.list', { targetId })
        if (loadRevisions.get(targetId) !== revision) return
        useProjectTrust.getState().setTargetProjects(targetId, projects)
        const { targetId: activeTargetId, selectedId } = get()
        const lost = activeTargetId === targetId && selectedId !== null &&
          !projects.some((item) => item.id === selectedId)
        patch((state) => {
          const ordered = orderProjects(projects, state.orderByTarget.get(targetId) ?? readIds(orderKey(targetId)))
          const next: Patch = {
            ...updateList(state, targetId, () => ({
              projects: orderProjects(ordered, state.pinned),
              loading: false,
              error: null,
            })),
            orderByTarget: rememberOrder(state.orderByTarget, targetId, ordered.map(({ id }) => id)),
            treeByTarget: pruneTree(state.treeByTarget, targetId, projects),
          }
          if (state.mixedOrder.length) {
            const mixedOrder = mixedOrderWithLoadedProjects(state, ordered)
            if (mixedOrder.length !== state.mixedOrder.length) Object.assign(next, rememberMixedOrder(mixedOrder))
          }
          // 当前项目被别处删掉时取消选中。
          return lost ? { ...next, selectedId: null } : next
        })
        if (lost) useCodex.getState().setContext(targetId, null)
        restoreSelection(targetId)
      } catch (err) {
        if (loadRevisions.get(targetId) !== revision) return
        patch((state) =>
          updateList(state, targetId, (list) => ({
            ...list,
            loading: false,
            error: friendlyError(err, t('加载项目失败')),
          })),
        )
      }
    },

    reloadAll: async () => {
      await Promise.all(Object.keys(get().byTarget).map((targetId) => get().load(targetId)))
    },

    setActiveTarget: (targetId) => {
      const switched = get().targetId !== targetId
      patch((state) => {
        if (state.targetId === targetId) return {}
        const keep =
          state.selectedId !== null &&
          projectListOf(state, targetId).projects.some((item) => item.id === state.selectedId)
        return { targetId, selectedId: keep ? state.selectedId : null }
      })
      const list = get().byTarget[targetId]
      if (list) restoreSelection(targetId)
      if (!list || (!list.loading && (switched || list.error))) void get().load(targetId)
    },

    select: async (project) => {
      activate(project)
      // 打开项目时刷新 lastOpenedAt；后端暂未实现时仍然允许进入对话。
      try {
        const saved = await call('projects.save', {
          id: project.id,
          targetId: project.targetId,
          name: project.name,
          path: project.path,
        })
        replaceProject(saved, (value, item) => ({ ...item, lastOpenedAt: value.lastOpenedAt }))
      } catch (err) {
        setError(project.targetId, friendlyError(err, t('刷新项目时间失败')))
      }
    },

    setExpanded: ({ targetId, id, groupId }, expanded) => {
      const { treeByTarget } = get()
      const tree = treeByTarget.get(targetId) ?? readTree(targetId) ?? { projectId: null, collapsedIds: [] }
      // 展开成员时所属项目组也要展开，否则成员仍藏在折叠区里。
      const opening = expanded ? [id, ...(groupId ? [groupId] : [])] : []
      if (expanded ? !opening.some((item) => tree.collapsedIds.includes(item)) : tree.collapsedIds.includes(id)) return
      const collapsedIds = expanded ? tree.collapsedIds.filter((item) => !opening.includes(item)) : [...tree.collapsedIds, id]
      set({ treeByTarget: rememberTree(treeByTarget, targetId, { ...tree, collapsedIds }) })
    },

    setVisibleProjectsExpanded: (targetIds, expanded) => {
      const state = get()
      let { treeByTarget } = state
      for (const targetId of targetIds) {
        const visibleIds = projectListOf(state, targetId).projects.filter(({ hidden }) => !hidden).map(({ id }) => id)
        if (!visibleIds.length) continue
        const tree = treeByTarget.get(targetId) ?? readTree(targetId) ?? { projectId: null, collapsedIds: [] }
        const collapsedIds = expanded
          ? tree.collapsedIds.filter((id) => !visibleIds.includes(id))
          : [...tree.collapsedIds, ...visibleIds.filter((id) => !tree.collapsedIds.includes(id))]
        if (collapsedIds.length === tree.collapsedIds.length) continue
        treeByTarget = rememberTree(treeByTarget, targetId, { ...tree, collapsedIds })
      }
      if (treeByTarget !== state.treeByTarget) set({ treeByTarget })
    },

    collapseAll: async (targetId) => {
      const list = get().byTarget[targetId]
      if (!list || (list.projects.length === 0 && (list.loading || list.error))) await get().load(targetId)
      const collapsedIds = projectListOf(get(), targetId).projects.map(({ id }) => id)
      if (!collapsedIds.length) return
      const { treeByTarget } = get()
      const tree = treeByTarget.get(targetId) ?? readTree(targetId)
      set({ treeByTarget: rememberTree(treeByTarget, targetId, { projectId: tree?.projectId ?? null, collapsedIds }) })
    },

    add: async (targetId, path, trusted, name) => {
      let project: Project
      try {
        project = await call('projects.save', { targetId, path, trusted, hidden: false, ...(name ? { name } : {}) })
      } catch (err) {
        setError(targetId, friendlyError(err, t('添加项目失败')))
        return null
      }
      // 保存已经完成，先用后端返回的记录更新侧栏和信任索引，再刷新完整列表。
      patch((state) => updateList(state, targetId, (list) => ({
        ...list,
        projects: list.projects.some(({ id }) => id === project.id)
          ? list.projects.map((item) => item.id === project.id ? project : item)
          : [...list.projects, project],
      })))
      useProjectTrust.getState().setTargetProjects(targetId, projectListOf(get(), targetId).projects)
      activate(project)
      void get().load(targetId)
      return project
    },

    importGroup: async (input) => {
      let group: Project
      try {
        ({ group } = await call('projects.importGroup', input))
      } catch (err) {
        setError(input.targetId, friendlyError(err, t('添加项目组失败')))
        return null
      }
      // 成员较多，直接重新读取完整列表（同时刷新信任索引），再打开项目组。
      await get().load(input.targetId)
      activate(projectListOf(get(), input.targetId).projects.find(({ id }) => id === group.id) ?? group)
      return group
    },

    addLocal: async (items, trusted) => {
      const targetId = LOCAL_TARGET.id
      let first: Project | undefined
      try {
        [first] = await call('projects.addLocal', { projects: items, trusted })
      } catch (err) {
        setError(targetId, friendlyError(err, t('添加项目失败')))
        return null
      }
      await get().load(targetId)
      if (!first) {
        setError(targetId, t('所选目录已不存在。'))
        return null
      }
      const { id } = first
      const project = projectListOf(get(), targetId).projects.find((item) => item.id === id) ?? first
      activate(project)
      return project
    },

    leaveGroup: async (project) => {
      if (!project.groupId) return
      try {
        await call('projects.save', { id: project.id, targetId: project.targetId, path: project.path, groupId: null })
        await get().load(project.targetId)
      } catch (err) {
        setError(project.targetId, friendlyError(err, t('移出项目组失败')))
      }
    },

    remove: async (id) => {
      const targetId = targetOfProject(get(), id) ?? get().targetId
      const message = (await get().removeMany([id])).get(id)
      if (message && targetId) setError(targetId, message)
    },

    removeMany: async (ids) => {
      const failures = new Map<string, string>()
      const changedTargets = new Set<string>()
      // 后端按写锁逐个处理，这里依次提交，已完成的项目立即从列表消失。
      for (const id of ids) {
        const targetId = targetOfProject(get(), id) ?? get().targetId
        try {
          await call('projects.remove', { id })
        } catch (err) {
          failures.set(id, friendlyError(err, t('删除项目失败')))
          continue
        }
        forgetProject(id, targetId)
        if (targetId) changedTargets.add(targetId)
      }
      await Promise.all([...changedTargets].map((targetId) => get().load(targetId)))
      return failures
    },

    setTrusted: async (project, trusted) => {
      if (project.trusted === trusted) return
      try {
        await call('projects.save', {
          id: project.id,
          targetId: project.targetId,
          name: project.name,
          path: project.path,
          trusted,
        })
        // 重新加载以同步信任索引，codex/run 两侧立即按新状态拦截。
        await get().load(project.targetId)
      } catch (err) {
        setError(project.targetId, friendlyError(err, t('更新项目信任失败')))
      }
    },

    rename: async (project, name) => {
      const trimmed = name.trim()
      if (!trimmed || trimmed === project.name) return
      try {
        const saved = await call('projects.save', {
          id: project.id,
          targetId: project.targetId,
          name: trimmed,
          path: project.path,
        })
        replaceProject(saved, (value) => value)
      } catch (err) {
        setError(project.targetId, friendlyError(err, t('重命名项目失败')))
      }
    },

    setExtraDirs: async (project, extraDirs) => {
      try {
        const saved = await call('projects.save', {
          id: project.id,
          targetId: project.targetId,
          name: project.name,
          path: project.path,
          extraDirs,
        })
        replaceProject(saved, (value) => value)
        return true
      } catch (err) {
        setError(project.targetId, friendlyError(err, t('更新附加目录失败')))
        return false
      }
    },

    togglePin: (id) => {
      patch((state) => {
        const pinned = state.pinned.includes(id) ? state.pinned.filter((item) => item !== id) : [...state.pinned, id]
        writeIds(PIN_KEY, pinned)
        const byTarget = Object.fromEntries(
          Object.entries(state.byTarget).map(([key, list]) => [
            key,
            { ...list, projects: orderProjects(list.projects, [...pinned, ...(state.orderByTarget.get(key) ?? [])]) },
          ]),
        )
        return { pinned, byTarget }
      })
    },

    sortByRecent: (targetId) => {
      patch((state) => {
        const projects = projectListOf(state, targetId).projects
        const sorted = [...projects].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt || a.id.localeCompare(b.id))
        const order = sorted.map(({ id }) => id)
        return {
          ...updateList(state, targetId, (list) => ({ ...list, projects: orderProjects(sorted, state.pinned) })),
          orderByTarget: rememberOrder(state.orderByTarget, targetId, order),
        }
      })
    },

    moveMixed: (id, anchorId, placement) => {
      set((state) => {
        if (state.pinned.includes(id) !== state.pinned.includes(anchorId)) return state
        const projects = mixedProjectsOf(state, useTargets.getState().targets.map((target) => target.id))
        if (!projects.some((item) => item.id === id) || !projects.some((item) => item.id === anchorId)) return state
        const order = mixedOrderWithLoadedProjects(state, projects)
        const next = moveId(order, id, anchorId, placement)
        return next === order ? state : rememberMixedOrder(next)
      })
    },

    sortMixedByRecent: (targetId) => {
      set((state) => {
        const projects = mixedProjectsOf(state, useTargets.getState().targets.map((target) => target.id))
        const pinned = new Set(state.pinned)
        const sorted = projects.filter((project) => !pinned.has(project.id) && (!targetId || project.targetId === targetId))
          .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt || a.id.localeCompare(b.id))
        if (sorted.length < 2) return state
        const sortedIds = new Set(sorted.map(({ id }) => id))
        let index = 0
        return rememberMixedOrder(mixedOrderWithLoadedProjects(state, projects).map((id) => sortedIds.has(id) ? sorted[index++]!.id : id))
      })
    },

    adoptOrder: (targetId, ids) => {
      if (targetId === null) {
        set((state) => {
          const projects = mixedProjectsOf(state, useTargets.getState().targets.map((target) => target.id))
          const order = mixedOrderWithLoadedProjects(state, projects)
          const next = adoptSubsetOrder(order, ids)
          return next.every((id, index) => id === state.mixedOrder[index]) && next.length === state.mixedOrder.length
            ? state : rememberMixedOrder(next)
        })
        return
      }
      patch((state) => {
        const projects = projectListOf(state, targetId).projects
        const pinnedIds = new Set(state.pinned)
        const nextPinned = adoptSubsetOrder(state.pinned, ids.filter((id) => pinnedIds.has(id)))
        const pinnedChanged = nextPinned.some((id, index) => id !== state.pinned[index])
        if (pinnedChanged) writeIds(PIN_KEY, nextPinned)
        const order = state.orderByTarget.get(targetId) ?? projects.map(({ id }) => id)
        // 置顶项目在手动顺序中的原位置保留，供取消置顶时恢复。
        const nextOrder = adoptSubsetOrder(order, ids.filter((id) => !pinnedIds.has(id)))
        return {
          ...(pinnedChanged ? { pinned: nextPinned } : {}),
          ...updateList(state, targetId, (list) => ({ ...list, projects: orderProjects(projects, [...nextPinned, ...nextOrder]) })),
          orderByTarget: rememberOrder(state.orderByTarget, targetId, nextOrder),
        }
      })
    },

    setHidden: async (project, hidden) => {
      const message = (await get().setHiddenMany([project], hidden)).get(project.id)
      if (message) setError(project.targetId, message)
    },

    setHiddenMany: async (projects, hidden) => {
      const failures = new Map<string, string>()
      for (const project of projects) {
        if ((project.hidden === true) === hidden) continue
        try {
          const saved = await call('projects.save', {
            id: project.id,
            targetId: project.targetId,
            name: project.name,
            path: project.path,
            hidden,
          })
          replaceProject(saved, (value, item) => ({ ...item, hidden: value.hidden === true }))
        } catch (err) {
          failures.set(project.id, friendlyError(err, t('更新项目显示状态失败')))
        }
      }
      return failures
    },

    move: (id, anchorId, placement) => {
      patch((state) => {
        const targetId = targetOfProject(state, id)
        if (!targetId || targetOfProject(state, anchorId) !== targetId) return {}
        const { pinned, orderByTarget } = state
        const projects = projectListOf(state, targetId).projects
        const isPinned = pinned.includes(id)
        if (isPinned !== pinned.includes(anchorId)) return {}
        const order = orderByTarget.get(targetId) ?? projects.map((item) => item.id)
        const setList = (next: Project[]) => updateList(state, targetId, (list) => ({ ...list, projects: next }))
        if (isPinned) {
          const nextPinned = moveId(pinned, id, anchorId, placement)
          if (nextPinned === pinned) return {}
          writeIds(PIN_KEY, nextPinned)
          return { pinned: nextPinned, ...setList(orderProjects(projects, [...nextPinned, ...order])) }
        }
        const unpinned = order.filter((entry) => !pinned.includes(entry))
        const moved = moveId(unpinned, id, anchorId, placement)
        if (moved === unpinned) return {}
        // 拖动普通项目时保留置顶项目在原顺序中的位置，供取消置顶时恢复。
        let index = 0
        const nextOrder = order.map((entry) => (pinned.includes(entry) ? entry : moved[index++]!))
        return {
          ...setList(orderProjects(projects, [...pinned, ...nextOrder])),
          orderByTarget: rememberOrder(orderByTarget, targetId, nextOrder),
        }
      })
    },
  }
})
