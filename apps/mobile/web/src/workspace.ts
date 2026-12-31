import { threadTools, toolsKey, type ThreadTools, isActiveThread, isTargetDisabled, isThreadOutcome, projectPathKey, t, type MobileServerCall } from '@qn/codex-client'
import { create } from 'zustand'
import { terminalLinkOf, useAgentTerminals } from './agentTerminals'
import { AGENTS, sessionListConfig, mobileChatEnabled, hasListedTitle, sessionKey, type MobileAgentSettings } from './agents'
import { getGateway, serverRpc } from './client'
import { reorder } from './sortable'
import { errorCode, parseProjects, parseStoredRecord } from './state'
import { onLocalThread, onServerEvt, onThreadsRemoved, onThreadForked, onWorkspaceActivity, useApp } from './store'
import { canContinueInTerminal, focusTerminal, launchTerminal } from './terminalLaunch'
import { observedFailureAt, startThreadAttention } from './threadAttention'
import { toast } from './toast'
import { parseUnreadChange, unreadKeysFromList, unreadThreadKey } from './unread'
import type { AgentKind, Connection, Project, Target } from './types'
import {
  parsePreferences, preferenceKey, visibleWorkspaceThreads, workspaceProjectKey, workspaceProjectRecency,
  workspaceThreadKey, type ThreadPreference, type WorkspacePreferences, type WorkspaceTab, type WorkspaceThread,
} from './workspaceModel'

export { closeTopSheet, registerBackHandler } from './backStack'
export {
  applyGroupOrder, displayPath, filterProjects, groupWorkspaceThreads, isWorkspaceTabDoubleTap, localDraftThread, orderWorkspaceProjects,
  orderWorkspaceThreads, pinnedFirst, recentThreadStatus, stickyGroupOrder, threadPreferenceKey, threadPreviewLine, visibleWorkspaceThreads,
  workspaceGroupKey, workspaceProjectKey, workspaceProjectRecency, workspaceThreadKey, type WorkspaceTab, type WorkspaceThread,
} from './workspaceModel'

export function filterWorkspaceTargets<T extends { targetId: string }>(rows: T[], targets: Target[]): T[] {
  if (!targets.length) return rows
  const ids = new Set(targets.map((target) => target.id))
  const present = rows.filter((row) => ids.has(row.targetId))
  return present.length === rows.length ? rows : present
}

/** 工作区隐藏已禁用主机的内容。只在展示时过滤，缓存保留，重新启用后立即恢复。 */
export function excludeDisabledTargets<T extends { targetId: string }>(rows: T[], targets: Target[]): T[] {
  const disabled = new Set(targets.filter(isTargetDisabled).map((target) => target.id))
  return disabled.size ? rows.filter((row) => !disabled.has(row.targetId)) : rows
}

type ProjectList = { items: Project[]; loading: boolean; error: boolean; loaded: boolean }
type SavedWorkspace = {
  fingerprint?: unknown
  threads?: unknown
  projects?: unknown
  preferences?: unknown
  sortByRecentUpdate?: unknown
  recentProjectRecency?: unknown
  activityPriority?: unknown
}

export function useWorkspacePreferences() {
  const activeId = useApp((state) => state.activeId)
  const fp = useApp((state) => state.connections.find((item) => item.id === activeId)?.fp)
  return useWorkspace((state) => {
    const prefs = activeId ? state.preferences[activeId] : undefined
    return prefs?.fp === fp ? prefs : undefined
  })
}

const STORE_KEY = 'workspace.sessions'
const MAX_SESSIONS = 100
const PROJECT_LIST_MAX_AGE_MS = 15_000
const defaultProjects: ProjectList = { items: [], loading: false, error: false, loaded: false }
const projectListReadAt = new WeakMap<Connection, number>()
const changedProjectLists = new WeakSet<Connection>()
// 同一连接对象会在 A → B → A 后继续使用，仅比较连接无法识别第一次的旧回包。
let workspaceEpoch = 0
let refreshThreadSnapshots: ((mode: 'missing' | 'all') => void) | undefined

export function workspaceToolsKey(connection: Pick<Connection, 'id' | 'fp'> | undefined, targetId: string): string {
  return toolsKey(connection ? JSON.stringify([connection.id, connection.fp]) : null, targetId)
}

/** 目录弹窗和主机项目页共用工作台缓存，写入成功后立即显示结果。 */
export function updateWorkspaceProjects(conn: Connection, saved: Project[], removed?: Project) {
  if (!useApp.getState().connections.includes(conn)) return
  const list = useWorkspace.getState().projects[conn.id] ?? defaultProjects
  const changed = new Set(saved.map(workspaceProjectKey))
  if (removed) changed.add(workspaceProjectKey(removed))
  const items = [...saved, ...list.items.filter((item) => !changed.has(workspaceProjectKey(item)))]
  useWorkspace.setState((state) => ({ projects: { ...state.projects, [conn.id]: { ...list, items } } }))
  persistWorkspace()
}

/** Hub 中继偶尔丢掉单个新连接，读取项目这类只读请求在网络类失败后补一次。 */
const PROJECT_LIST_RETRY_MS = 600
const RETRYABLE_RPC_CODES = new Set(['network', 'timeout'])

async function readProjectList(connection: Connection, epoch: number): Promise<unknown> {
  try {
    return await getGateway().rpc(connection, 'projects.list', {})
  } catch (err) {
    if (!RETRYABLE_RPC_CODES.has(errorCode(err))) throw err
    await new Promise((resolve) => setTimeout(resolve, PROJECT_LIST_RETRY_MS))
    if (epoch !== workspaceEpoch || !useApp.getState().connections.includes(connection)) throw err
    return getGateway().rpc(connection, 'projects.list', {})
  }
}
type WorkspaceState = {
  tab: WorkspaceTab
  deviceRefresh: { desktopId: string; switched: boolean; dueAt: number } | null
  setTab: (tab: WorkspaceTab) => void
  threads: Record<string, WorkspaceThread[]>
  projects: Record<string, ProjectList>
  preferences: Record<string, WorkspacePreferences>
  /** false 表示已选固定顺序，启动时读取的旧缓存不能覆盖这次选择。 */
  sortByRecentUpdate: Partial<Record<string, boolean>>
  /** 返回工作台或重开应用时沿用上一次应用的排序，按配对电脑保存在本机。 */
  recentProjectRecency: Partial<Record<string, ReadonlyMap<string, number>>>
  loadProjects: (desktopId: string, options?: { refreshSettings?: boolean | 'reuse'; reuse?: boolean; targetsReady?: Promise<void>; changed?: boolean }) => Promise<void>
}

const isThread = (row: unknown): row is WorkspaceThread => {
  if (!row || typeof row !== 'object') return false
  const value = row as Partial<WorkspaceThread>
  return typeof value.id === 'string' && typeof value.targetId === 'string' && typeof value.projectId === 'string'
    && typeof value.cwd === 'string' && typeof value.title === 'string' && typeof value.preview === 'string' && typeof value.updatedAt === 'number'
    && (value.agent === 'codex' || value.agent === 'claude' || value.agent === 'pi')
}

function parseProjectRecency(raw: unknown): ReadonlyMap<string, number> | undefined {
  if (!Array.isArray(raw)) return
  const entries = new Map<string, number>()
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length !== 2) continue
    const [key, time] = entry
    if (typeof key === 'string' && typeof time === 'number' && Number.isFinite(time)) entries.set(key, time)
  }
  return entries.size ? entries : undefined
}

function mergeThreads(
  desktopId: string, previous: WorkspaceThread[], next: WorkspaceThread[], archived: Record<string, true>,
  /** 电脑刚返回的会话列表以服务器时间为准，旧缓存里被「点开即刷新」抬高的时间随之纠正。 */
  serverTime = false,
): WorkspaceThread[] {
  const merged = new Map(previous.map((item) => [workspaceThreadKey(item), item]))
  for (const item of next) {
    const key = workspaceThreadKey(item)
    const old = merged.get(key)
    const updatedAt = serverTime ? item.updatedAt : Math.max(old?.updatedAt ?? 0, item.updatedAt)
    // 新会话的摘要写入前服务端只返回「未命名对话」，不能盖掉已显示的首条消息标题。
    const titled = old && !hasListedTitle(item) && hasListedTitle(old) ? { title: old.title, preview: old.preview } : {}
    const row = { ...old, ...item, ...titled, activity: item.activity, updatedAt }
    // 内容没变时沿用原对象，刷新后不重绘整张列表。
    merged.set(key, old && sameThread(old, row) ? old : row)
  }
  const rows = visibleWorkspaceThreads([...merged.values()], desktopId, archived)
    .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_SESSIONS)
  return rows.length === previous.length && rows.every((row, index) => row === previous[index]) ? previous : rows
}

function sameThread(a: WorkspaceThread, b: WorkspaceThread): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof WorkspaceThread>
  return [...keys].every((key) => Object.is(a[key], b[key]))
}

function projectsFromThreads(threads: WorkspaceThread[]): Project[] {
  const projects = new Map<string, Pick<Project, 'id' | 'path' | 'targetId'>>()
  for (const { projectId: id, cwd: path, targetId } of threads) {
    if (path) projects.set(JSON.stringify([targetId, id]), { id, path, targetId })
  }
  return parseProjects([...projects.values()])
}

let storageRead = Promise.resolve()
let storageWrites = Promise.resolve()

export async function readCachedWorkspaceProject(conn: Pick<Connection, 'id' | 'fp'>, targetId: string, projectId: string): Promise<Project | undefined> {
  const raw = await getGateway().storageGet(STORE_KEY).catch(() => null)
  const row = parseStoredRecord(raw)[conn.id] as SavedWorkspace | undefined
  if (!row || (typeof row.fingerprint === 'string' && row.fingerprint !== conn.fp)) return
  const rows = Array.isArray(row) ? row : row.threads
  const projects = Array.isArray(row.projects) ? parseProjects(row.projects) : projectsFromThreads(Array.isArray(rows) ? rows.filter(isThread) : [])
  return projects.find((project) => project.targetId === targetId && project.id === projectId)
}

let persistQueued = false
function persistWorkspace(onError?: () => void) {
  // 写入时读取最新状态，排队中的一次已包含本次改动。
  if (persistQueued && !onError) return
  persistQueued = true
  const gateway = getGateway()
  const read = storageRead
  // 先合并旧缓存，避免启动阶段的第一次刷新覆盖其他电脑的历史。
  storageWrites = storageWrites.then(async () => {
    await read
    persistQueued = false
    const { projects, threads, preferences, sortByRecentUpdate, recentProjectRecency } = useWorkspace.getState()
    const fingerprints = new Map(useApp.getState().connections.map(({ id, fp }) => [id, fp]))
    const desktops = new Set([...Object.keys(projects), ...Object.keys(threads), ...Object.keys(preferences), ...Object.keys(sortByRecentUpdate)])
    const stored = Object.fromEntries([...desktops].map((id) => {
      const rows = threads[id] ?? []
      const recency = recentProjectRecency[id]
      return [id, {
        fingerprint: fingerprints.get(id),
        projects: projects[id]?.items ?? projectsFromThreads(rows),
        threads: rows.map(({ activity: _activity, ...thread }) => ({ ...thread, preview: '' })),
        preferences: preferences[id],
        sortByRecentUpdate: sortByRecentUpdate[id],
        ...(sortByRecentUpdate[id] && recency ? { recentProjectRecency: [...recency] } : {}),
      }]
    }))
    await gateway.storageSet(STORE_KEY, JSON.stringify(stored))
  }).catch(() => onError?.())
}

/** 只改未读标记，不动排序时间。 */
export function patchUnread(desktopId: string, unreadOf: (thread: WorkspaceThread) => boolean | undefined): void {
  const threads = useWorkspace.getState().threads[desktopId]
  if (!threads) return
  let changed = false
  const next = threads.map((thread) => {
    const unread = unreadOf(thread)
    if (unread === undefined || !!thread.unread === unread) return thread
    changed = true
    return { ...thread, unread }
  })
  if (!changed) return
  useWorkspace.setState((current) => ({ threads: { ...current.threads, [desktopId]: next } }))
  persistWorkspace()
}

function groupByTarget(items: Project[]) {
  const targets = new Map<string, Project[]>()
  for (const project of items) {
    const group = targets.get(project.targetId)
    if (group) group.push(project)
    else targets.set(project.targetId, [project])
  }
  return targets
}

async function refreshWorkspaceSessions(connection: Connection, items: Project[], manual: boolean, agent?: AgentKind): Promise<void> {
  // 各目标、各 Agent 分开查询，先返回的先显示，不等最慢的那个。
  const targets = groupByTarget(items)
  const { sessions } = useApp.getState()
  const tasks = [...targets].flatMap(([targetId, projects]) => (agent ? [agent] : AGENTS).map((kind) => ({
    opened: sessions[sessionKey(targetId, kind)]?.opened === true,
    done: discoverSessions(connection, projects, manual, kind),
  })))
  if (!manual) {
    await Promise.all(tasks.map(({ done }) => done))
    return
  }
  // 下拉刷新会启动尚未运行的 Agent，可能要好几秒。已打开的读完即结束，其余在后台补上。
  const opened = tasks.filter((task) => task.opened)
  await Promise.all((opened.length ? opened : tasks).map(({ done }) => done))
}

// 偏好切换只补查受影响的通道。显示方式等与列表无关的设置不触发全量重读。
async function refreshChangedAgents(connection: Connection, items: Project[], before: MobileAgentSettings | null) {
  const after = useApp.getState().agentSettings
  if (before === after) return
  const tasks: Promise<void>[] = []
  for (const [targetId, projects] of groupByTarget(items)) {
    for (const kind of AGENTS) {
      const next = sessionListConfig(after, targetId, kind)
      if (next && next !== sessionListConfig(before, targetId, kind)) {
        tasks.push(discoverSessions(connection, projects, true, kind))
      }
    }
  }
  await Promise.all(tasks)
}

async function discoverSessions(connection: Connection, items: Project[], manual: boolean, agent: AgentKind): Promise<void> {
  const { id: desktopId } = connection
  // 单个目标或 Agent 查找失败不影响其他结果。
  const discovered = await useApp.getState().discoverWorkspaceSessions(items, manual, agent).catch(() => [])
  const app = useApp.getState()
  const workspace = useWorkspace.getState()
  if (app.activeId !== desktopId || app.page !== 'workspace' || workspace.tab !== 'sessions' || !app.connections.includes(connection)) return
  // 会话查询期间刷新项目后，只归入当前仍存在且目录相符的项目。
  const paths = new Map(workspace.projects[desktopId]?.items.map((project) => [workspaceProjectKey(project), projectPathKey(project.path)]))
  const current = discovered.filter((thread) => paths.get(workspaceProjectKey({ targetId: thread.targetId, id: thread.projectId })) === projectPathKey(thread.cwd))
  if (!current.length) return
  const previous = workspace.threads[desktopId] ?? []
  const threads = mergeThreads(desktopId, previous, current, app.archivedThreads)
  if (threads === previous) return
  useWorkspace.setState((state) => ({ threads: { ...state.threads, [desktopId]: threads } }))
  persistWorkspace()
}

const projectScope = (project: Project) => JSON.stringify([workspaceProjectKey(project), projectPathKey(project.path)])

// 工作台的终端浮层不改变选中项目，首条消息需按终端所在项目补读标题。
export async function refreshTerminalWorkspace(desktopId: string, project: Project, agent: AgentKind): Promise<void> {
  const app = useApp.getState()
  if (app.activeId !== desktopId || app.page !== 'workspace' || useWorkspace.getState().tab !== 'sessions') return
  const connection = app.connections.find((item) => item.id === desktopId)
  if (connection) await refreshWorkspaceSessions(connection, [project], false, agent).catch(() => undefined)
}

/** 终端里的对话有新内容时重读所在项目的对话列表，选中的项目走当前列表，其余走工作台。 */
export async function refreshTerminalThreads(desktopId: string, target: Pick<Project, 'id' | 'targetId'>, agent: AgentKind): Promise<void> {
  const app = useApp.getState()
  if (app.activeId !== desktopId) return
  if (app.selectedTargetId === target.targetId && app.selectedProjectId === target.id) {
    await app.refreshThreads({ skipFailed: true })
    return
  }
  const project = useWorkspace.getState().projects[desktopId]?.items.find((item) => item.targetId === target.targetId && item.id === target.id)
  if (project) await refreshTerminalWorkspace(desktopId, project, agent)
}

/** 对话列表里是否已有这个会话的正式标题，终端占位行和「未命名对话」都不算。 */
export function hasWorkspaceTitle(desktopId: string, target: Pick<Project, 'id' | 'targetId'>, agent: AgentKind, threadId: string): boolean {
  const app = useApp.getState()
  const selected = app.activeId === desktopId && app.selectedTargetId === target.targetId && app.selectedProjectId === target.id
  const cached = (useWorkspace.getState().threads[desktopId] ?? []).filter((thread) => thread.targetId === target.targetId)
  return [...(selected ? app.threads : []), ...cached].some((thread) => thread.agent === agent && thread.id === threadId && hasListedTitle(thread))
}

export const useWorkspace = create<WorkspaceState>((set, get) => ({
  tab: 'sessions',
  deviceRefresh: null,
  setTab: (tab) => {
    if (get().tab === tab) return
    const app = useApp.getState()
    if (app.page === 'workspace') app.cancelPendingNavigation()
    set({ tab })
  },
  threads: {},
  projects: {},
  preferences: {},
  sortByRecentUpdate: {},
  recentProjectRecency: {},
  loadProjects: async (desktopId, { refreshSettings = false, reuse = false, targetsReady, changed } = {}) => {
    const connection = useApp.getState().connections.find((item) => item.id === desktopId)
    if (!connection) return
    const epoch = workspaceEpoch
    // 列表查询不包含未读、待审批和失败等快照。切换时补漏，下拉和重选时主动核对，不阻塞会话显示。
    if (refreshSettings && targetsReady) void targetsReady.then(() => {
      const app = useApp.getState()
      if (epoch === workspaceEpoch && app.activeId === desktopId && app.eventsConnected && app.connections.includes(connection)) {
        refreshThreadSnapshots?.(refreshSettings === 'reuse' ? 'missing' : 'all')
      }
    })
    if (changed) changedProjectLists.add(connection)
    if (get().projects[desktopId]?.loading) return
    const syncSelection = changedProjectLists.delete(connection)
    const patch = (value: Partial<ProjectList>) => set((state) => ({
      projects: {
        ...state.projects,
        [desktopId]: { ...(state.projects[desktopId] ?? defaultProjects), ...value },
      },
    }))
    const showsSessions = () => epoch === workspaceEpoch && get().tab === 'sessions' && useApp.getState().activeId === desktopId
    const cached = get().projects[desktopId]
    // 切换设备时目标状态和设置已由 activate 发起读取。等它们就绪即可查缓存目录，不必等项目列表。
    const known = refreshSettings && showsSessions() && cached?.loaded ? cached.items : []
    const priorAgents = useApp.getState().agentSettings
    const settings = refreshSettings ? useApp.getState().loadAgentSettings(refreshSettings === 'reuse' ? 'reuse' : 'refresh') : undefined
    const searchKnown = async () => {
      if (refreshSettings === 'reuse') {
        await Promise.all([targetsReady, settings])
        if (!showsSessions() || !useApp.getState().connections.includes(connection)) return
      }
      const targets = useApp.getState().targets
      return refreshWorkspaceSessions(connection, excludeDisabledTargets(filterWorkspaceTargets(known, targets), targets), true)
    }
    const early = known.length ? searchKnown() : undefined
    try {
      let items: Project[]
      if (reuse && !syncSelection && cached?.loaded && !cached.error && Date.now() - (projectListReadAt.get(connection) ?? -Infinity) < PROJECT_LIST_MAX_AGE_MS) {
        items = cached.items
      } else {
        patch({ loading: true, error: false })
        const before = get().projects[desktopId]?.items
        const data = await readProjectList(connection, epoch)
        await targetsReady
        if (epoch !== workspaceEpoch) return
        if (!useApp.getState().connections.includes(connection)) {
          if (get().projects[desktopId]) patch({ loading: false })
          return
        }
        // 刷新途中增删了项目，丢弃旧快照，重新取一次完整列表。
        if (get().projects[desktopId]?.items !== before || changedProjectLists.has(connection)) {
          patch({ loading: false })
          return get().loadProjects(desktopId, { refreshSettings, changed: syncSelection })
        }
        const app = useApp.getState()
        items = filterWorkspaceTargets(parseProjects(data), app.activeId === desktopId ? app.targets : [])
        // 网关返回同一份项目时保留数组引用，避免重算分组和重写整份会话缓存。
        if (cached?.loaded && cached.items.length === items.length && items.every((project, index) => {
          const old = cached.items[index]!
          return old.id === project.id && old.targetId === project.targetId && old.name === project.name &&
            old.path === project.path && old.lastOpenedAt === project.lastOpenedAt && old.trusted === project.trusted
        })) items = cached.items
        projectListReadAt.set(connection, Date.now())
        patch({ items, loading: false, loaded: true })
        if (syncSelection && app.activeId === desktopId && app.selectedTargetId) {
          useApp.setState({ projects: items.filter((item) => item.targetId === app.selectedTargetId) })
        }
        if (items !== cached?.items) persistWorkspace()
      }
      if (!showsSessions()) return
      items = excludeDisabledTargets(items, useApp.getState().targets)
      if (!refreshSettings) return refreshWorkspaceSessions(connection, items, false)
      const searched = new Set(known.map(projectScope))
      const added = items.filter((project) => !searched.has(projectScope(project)))
      // 新项目可能已经用上刚返回的设置，按各批次实际使用的配置决定是否补查。
      const addedAgents = useApp.getState().agentSettings
      await Promise.all([
        early,
        added.length ? refreshWorkspaceSessions(connection, added, true) : undefined,
        refreshSettings === true && settings?.then(async () => {
          if (!showsSessions() || !useApp.getState().connections.includes(connection)) return
          if (addedAgents === priorAgents) return refreshChangedAgents(connection, items, priorAgents)
          const retained = items.filter((project) => searched.has(projectScope(project)))
          await Promise.all([
            refreshChangedAgents(connection, retained, priorAgents),
            refreshChangedAgents(connection, added, addedAgents),
          ])
        }),
      ])
    } catch {
      if (epoch !== workspaceEpoch) return
      // 本次连接已读到过项目时保留列表、不弹错误条；不更新读取时间，下次进入或刷新会重读。
      const current = get().projects[desktopId]
      if (current) patch({ loading: false, error: !(current.loaded && current.items.length) })
    }
  },
}))

// 排序选择需要在离开页面前同步落盘，不能排在整份工作台缓存的异步写入之后。
// 只保存模式和项目 ID 对应的时间，原工作台快照仍用于兼容旧版和本地存储不可用的情况。
const sortKey = ({ id, fp }: Connection) => 'qn.mobile.workspaceSort:' + JSON.stringify([id, fp])

function updateWorkspaceSort(desktopId: string, enabled: boolean, recency?: ReadonlyMap<string, number>) {
  useWorkspace.setState((state) => ({
    sortByRecentUpdate: { ...state.sortByRecentUpdate, [desktopId]: enabled },
    recentProjectRecency: { ...state.recentProjectRecency, [desktopId]: recency },
  }))
}

function restoreWorkspaceSort(connection: Connection) {
  let raw: string | null
  try { raw = localStorage.getItem(sortKey(connection)) } catch { return }
  const saved = parseStoredRecord(raw)
  const enabled = saved.sortByRecentUpdate
  if (typeof enabled === 'boolean') {
    updateWorkspaceSort(connection.id, enabled, enabled ? parseProjectRecency(saved.recentProjectRecency) : undefined)
  }
}

function clearWorkspaceSort(connection: Connection) {
  try { localStorage.removeItem(sortKey(connection)) } catch { /* 存储不可用。 */ }
}

function applyWorkspaceSort(desktopId: string, enabled: boolean, recency?: ReadonlyMap<string, number>) {
  updateWorkspaceSort(desktopId, enabled, recency)
  const connection = useApp.getState().connections.find((item) => item.id === desktopId)
  let saved = false
  if (connection) {
    try {
      localStorage.setItem(sortKey(connection), JSON.stringify({
        sortByRecentUpdate: enabled, recentProjectRecency: recency && [...recency],
      }))
      saved = true
    } catch {
      // 写入失败时不能让旧选择在下次启动时覆盖工作台缓存。
      clearWorkspaceSort(connection)
    }
  }
  persistWorkspace(saved ? undefined : () => {
    if (useApp.getState().activeId === desktopId) toast(t('无法保存到本机存储，重启后可能恢复到上次保存值。'), { tone: 'warn' })
  })
}

export function setWorkspaceSortByRecentUpdate(desktopId: string, enabled: boolean, latest?: ReadonlyMap<string, number>): void {
  if (useApp.getState().activeId !== desktopId || useWorkspace.getState().sortByRecentUpdate[desktopId] === enabled) return
  applyWorkspaceSort(desktopId, enabled, enabled ? latest : undefined)
}

export function refreshWorkspaceProjectOrder(desktopId: string, latest?: ReadonlyMap<string, number>): void {
  const { activeId, archivedThreads } = useApp.getState()
  const { threads, projects, sortByRecentUpdate } = useWorkspace.getState()
  if (activeId !== desktopId || !sortByRecentUpdate[desktopId]) return
  const recency = latest ?? workspaceProjectRecency(
    visibleWorkspaceThreads(threads[desktopId] ?? [], desktopId, archivedThreads),
    projects[desktopId]?.items ?? [],
  )
  applyWorkspaceSort(desktopId, true, recency)
}

function changePreferences(desktopId: string, change: (current: WorkspacePreferences) => WorkspacePreferences): void {
  const fp = useApp.getState().connections.find((item) => item.id === desktopId)?.fp
  if (!fp) return
  useWorkspace.setState(({ preferences }) => {
    const saved = preferences[desktopId]
    const current = saved?.fp === fp ? saved : { fp, threads: {}, projectOrders: {} }
    return { preferences: { ...preferences, [desktopId]: change(current) } }
  })
  persistWorkspace()
}

export function changeThreadPreference(desktopId: string, thread: Pick<WorkspaceThread, 'targetId' | 'agent' | 'id'>, patch: ThreadPreference): void {
  changePreferences(desktopId, (current) => {
    const key = preferenceKey(thread)
    const threads = { ...current.threads, [key]: { ...current.threads[key], ...patch } }
    if (!threads[key]!.title && !threads[key]!.pinned && !threads[key]!.forked) delete threads[key]
    return { ...current, threads }
  })
}

export function renameCachedThread(desktopId: string, thread: WorkspaceThread, title: string): void {
  useWorkspace.setState(({ threads }) => ({ threads: { ...threads, [desktopId]: (threads[desktopId] ?? []).map((item) =>
    preferenceKey(item) === preferenceKey(thread) ? { ...item, title } : item) } }))
  persistWorkspace()
}

export function moveWorkspaceProject(desktopId: string, project: Project, rows: Project[], offset: -1 | 1): void {
  const index = rows.findIndex(({ id }) => id === project.id)
  const neighbor = rows[index + offset]
  if (index < 0 || !neighbor) return
  const ids = rows.map(({ id }) => id)
  ids[index] = neighbor.id
  ids[index + offset] = project.id
  changePreferences(desktopId, (current) => ({ ...current, projectOrders: { ...current.projectOrders, [project.targetId]: ids } }))
}

/** 置顶或取消置顶项目（仅此手机）；新置顶的项目排在已置顶项目之前。 */
export function toggleProjectPin(desktopId: string, project: Pick<Project, 'targetId' | 'id'>): void {
  const key = workspaceProjectKey(project)
  changePreferences(desktopId, (current) => {
    const pinned = current.pinnedProjects ?? []
    const next = pinned.includes(key) ? pinned.filter((item) => item !== key) : [key, ...pinned]
    const { pinnedProjects: _, ...rest } = current
    return next.length ? { ...rest, pinnedProjects: next } : rest
  })
}

/** 收起或展开会话页里某个项目的会话列表（仅此手机）。 */
export function toggleProjectCollapse(desktopId: string, project: Pick<Project, 'targetId' | 'id'>): void {
  const key = workspaceProjectKey(project)
  changePreferences(desktopId, (current) => {
    const collapsed = current.collapsedProjects ?? []
    const next = collapsed.includes(key) ? collapsed.filter((item) => item !== key) : [...collapsed, key]
    const { collapsedProjects: _, ...rest } = current
    return next.length ? { ...rest, collapsedProjects: next } : rest
  })
}

/** 长按拖动后保存当前目标下的项目顺序（仅此手机）。 */
export function placeWorkspaceProject(desktopId: string, rows: Project[], from: number, to: number): void {
  const moved = rows[from]
  if (!moved || from === to || !rows[to]) return
  const ids = reorder(rows.map(({ id }) => id), from, to)
  changePreferences(desktopId, (current) => ({ ...current, projectOrders: { ...current.projectOrders, [moved.targetId]: ids } }))
}

/**
 * 会话页长按拖动项目分组后，把 moved 挪到 anchor 的位置（仅此手机）。
 * order 为不含置顶提前的完整分组顺序；置顶项目之间只调整置顶列表，取消置顶后仍回到原位。
 */
export function placeWorkspaceGroup(desktopId: string, order: readonly string[], moved: string, anchor: string): void {
  if (moved === anchor) return
  changePreferences(desktopId, (current) => {
    const pinned = current.pinnedProjects ?? []
    if (pinned.includes(moved) !== pinned.includes(anchor)) return current
    const list = pinned.includes(moved) ? pinned : order
    const next = reorder(list, list.indexOf(moved), list.indexOf(anchor))
    return list === pinned ? { ...current, pinnedProjects: next } : { ...current, groupOrder: next }
  })
}

/**
 * 长按拖动后保存某个项目下的会话顺序（仅此手机）。
 * rows 为当前显示的会话；只保存当前仍在的会话，已归档或删除的自然淘汰。
 */
export function placeWorkspaceThread(
  desktopId: string, project: Pick<Project, 'targetId' | 'id'>, rows: readonly Pick<WorkspaceThread, 'targetId' | 'agent' | 'id'>[], from: number, to: number,
): void {
  if (from === to || !rows[from] || !rows[to]) return
  const keys = reorder(rows.map(preferenceKey), from, to)
  const projectKey = workspaceProjectKey(project)
  changePreferences(desktopId, (current) => ({ ...current, threadOrders: { ...current.threadOrders, [projectKey]: keys } }))
}

export function startWorkspaceObserver(): () => void {
  const attention = startThreadAttention()
  let stop = false
  const removedDesktops = new Set<string>()
  const cachedFingerprints = new Map<string, string>()
  for (const connection of useApp.getState().connections) restoreWorkspaceSort(connection)
  storageRead = getGateway().storageGet(STORE_KEY).then((raw) => {
    if (!raw || stop) return
    const app = useApp.getState()
    const archived = app.archivedThreads
    let pruned = false
    useWorkspace.setState((state) => {
      const threads = { ...state.threads }
      const projects = { ...state.projects }
      const preferences = { ...state.preferences }
      const sortByRecentUpdate = { ...state.sortByRecentUpdate }
      const recentProjectRecency = { ...state.recentProjectRecency }
      for (const [id, entry] of Object.entries(parseStoredRecord(raw))) {
        if (removedDesktops.has(id)) continue
        const snapshot = entry as SavedWorkspace | null
        const fp = useApp.getState().connections.find((connection) => connection.id === id)?.fp
        if (typeof snapshot?.fingerprint === 'string') {
          if (fp !== undefined && snapshot.fingerprint !== fp) continue
          cachedFingerprints.set(id, snapshot.fingerprint)
        }
        const prefs = parsePreferences(snapshot?.preferences)
        if (prefs && !preferences[id]) preferences[id] = prefs
        if (sortByRecentUpdate[id] === undefined) {
          if (typeof snapshot?.sortByRecentUpdate === 'boolean') sortByRecentUpdate[id] = snapshot.sortByRecentUpdate
          // 旧版保存的是活动快照，迁移选项后直接以会话更新时间排序。
          else if (Array.isArray(snapshot?.activityPriority)) sortByRecentUpdate[id] = true
          if (sortByRecentUpdate[id]) recentProjectRecency[id] = parseProjectRecency(snapshot?.recentProjectRecency)
        }
        const rows = Array.isArray(entry) ? entry : snapshot?.threads
        if (!Array.isArray(rows)) continue
        const targets = app.activeId === id ? app.targets : []
        const savedThreads = rows.filter(isThread)
        const retainedThreads = filterWorkspaceTargets(savedThreads, targets)
        threads[id] = mergeThreads(id, retainedThreads, threads[id] ?? [], archived)
        pruned ||= retainedThreads !== savedThreads
        if (!projects[id]?.loaded) {
          // 旧版只存了会话，离线时用会话目录补出项目分组。
          const cached = Array.isArray(snapshot?.projects) ? parseProjects(snapshot.projects) : projectsFromThreads(threads[id])
          const retainedProjects = filterWorkspaceTargets(cached, targets)
          pruned ||= retainedProjects !== cached
          const items = new Map([...retainedProjects, ...(projects[id]?.items ?? [])]
            .map((project) => [JSON.stringify([project.targetId, project.id]), project]))
          projects[id] = { ...(projects[id] ?? defaultProjects), items: [...items.values()] }
        }
      }
      return { threads, projects, preferences, sortByRecentUpdate, recentProjectRecency }
    })
    if (pruned) persistWorkspace()
  }).catch(() => undefined)

  const visibleChat = (state: ReturnType<typeof useApp.getState>, thread: Pick<WorkspaceThread, 'targetId' | 'agent' | 'id'>) =>
    (typeof document === 'undefined' || document.visibilityState !== 'hidden')
    && state.page === 'chat' && state.selectedTargetId === thread.targetId
    && state.selectedThreadId === thread.id && state.selectedAgent === thread.agent
  // 未读状态以目标机 daemon 为准，电脑与手机共用：手机看过的会话，电脑上也算已读。
  // 记录哪些目标的 daemon 支持共享未读；旧版 daemon 仍按手机本地规则标记。
  const sharedUnread = new Map<string, 'event' | 'list'>()
  const targetKey = (desktopId: string, targetId: string) => JSON.stringify([desktopId, targetId])
  const unreadReq = (targetId: string, request: MobileServerCall<'thread.unread.list' | 'thread.unread.set'>): Promise<unknown> => {
    const state = useApp.getState()
    const conn = state.connections.find((item) => item.id === state.activeId)
    if (!conn) return Promise.reject(new Error('no connection'))
    return serverRpc(conn, { targetId, ...request })
  }
  const markRead = (targetId: string, agent: AgentKind, threadId: string, failedAt?: number) => {
    const desktopId = useApp.getState().activeId
    const seen = failedAt ?? (desktopId ? observedFailureAt(desktopId, targetId, agent, threadId) : undefined)
    void unreadReq(targetId, { method: 'thread.unread.set', params: { agent, threadId, unread: false,
      ...(seen !== undefined ? { failedAt: seen } : {}) } }).catch(() => undefined)
  }
  // 只在本次连接内合并未读读取。请求期间到达的事件优先于较早的快照。
  type UnreadRead = { again: boolean; changed: Set<string> }
  const pulling = new Map<string, UnreadRead>()
  const readUnread = async (desktopId: string, targetId: string, read: UnreadRead) => {
    const connection = useApp.getState().connections.find((item) => item.id === desktopId)
    if (!connection || useApp.getState().activeId !== desktopId) return
    let keys: Set<string> | null
    try {
      const result = await serverRpc<{ tools?: ThreadTools }>(connection, { targetId, method: 'thread.unread.list', params: {} })
      if (stop || pulling.get(targetKey(desktopId, targetId)) !== read || !useApp.getState().connections.includes(connection)) return
      keys = unreadKeysFromList(result)
      if (keys) threadTools.update(workspaceToolsKey(connection, targetId), result?.tools)
    } catch {
      return
    }
    if (!keys || useApp.getState().activeId !== desktopId) return
    sharedUnread.set(targetKey(desktopId, targetId), 'list')
    const state = useApp.getState()
    patchUnread(desktopId, (thread) => {
      if (thread.targetId !== targetId) return undefined
      const key = unreadThreadKey(thread.agent, thread.id)
      if (read.changed.has(key)) return undefined
      const unread = keys.has(key)
      if (unread && visibleChat(state, thread)) {
        markRead(thread.targetId, thread.agent, thread.id)
        return false
      }
      return unread
    })
  }
  const pullUnread = async (desktopId: string, targetId: string) => {
    const flight = targetKey(desktopId, targetId)
    const pending = pulling.get(flight)
    if (pending) {
      pending.again = true
      return
    }
    const read: UnreadRead = { again: false, changed: new Set() }
    pulling.set(flight, read)
    do {
      read.again = false
      read.changed.clear()
      await readUnread(desktopId, targetId, read)
      if (stop || pulling.get(flight) !== read) return
    } while (read.again)
    pulling.delete(flight)
  }
  const refreshSnapshots = (mode: 'missing' | 'all') => {
    const { activeId, targetStates } = useApp.getState()
    if (!activeId) return
    attention.refresh(mode)
    for (const [id, target] of Object.entries(targetStates)) {
      const key = targetKey(activeId, id)
      if (target.state !== 'ready' || pulling.has(key) || (mode === 'missing' && sharedUnread.get(key) === 'list')) continue
      void pullUnread(activeId, id)
    }
  }
  refreshThreadSnapshots = refreshSnapshots
  // 网关不补发连接前的事件，也不下发早已就绪的目标状态：冷启动、重连、回到前台和发现新会话时都要主动拉取。
  const pullThreadsUnread = (threads?: WorkspaceThread[]) => {
    const { activeId, eventsConnected, targetStates } = useApp.getState()
    if (!activeId || !eventsConnected) return
    const rows = threads ?? useWorkspace.getState().threads[activeId] ?? []
    const ids = new Set(rows.map((thread) => thread.targetId))
    // 只有已归档对话的目标也需要探测正文搜索能力。
    if (!threads) {
      for (const [id, target] of Object.entries(targetStates)) if (target.state === 'ready') ids.add(id)
    }
    for (const targetId of ids) {
      const target = targetStates[targetId]
      if (!target || target.state === 'ready') void pullUnread(activeId, targetId)
    }
  }
  const stopNewThreads = useWorkspace.subscribe((now, before) => {
    const { activeId } = useApp.getState()
    if (!activeId || now.threads[activeId] === before.threads[activeId]) return
    const known = new Set((before.threads[activeId] ?? []).map(workspaceThreadKey))
    const added = (now.threads[activeId] ?? []).filter((thread) => !known.has(workspaceThreadKey(thread)))
    if (added.length) pullThreadsUnread(added)
  })
  // 正在查看的会话变化（或回到前台）时回写已读，电脑端随之清除未读。
  let viewedKey: string | null = null
  const syncViewed = () => {
    const state = useApp.getState()
    const { selectedTargetId: targetId, selectedThreadId: threadId, selectedAgent: agent } = state
    const visible = !!state.activeId && !!targetId && !!threadId && !!agent
      && visibleChat(state, { targetId, agent, id: threadId })
    const key = visible ? JSON.stringify([state.activeId, targetId, agent, threadId]) : null
    if (key === viewedKey) return
    viewedKey = key
    if (visible) markRead(targetId, agent, threadId)
  }
  const stopServerEvt = onServerEvt((desktopId, targetId, name, payload) => {
    if (name === 'server.restarted') {
      const key = targetKey(desktopId, targetId)
      pulling.delete(key)
      sharedUnread.delete(key)
      if (useApp.getState().eventsConnected) void pullUnread(desktopId, targetId)
      return
    }
    if (name === 'thread.tools') {
      const connection = useApp.getState().connections.find((item) => item.id === desktopId)
      if (connection) threadTools.update(workspaceToolsKey(connection, targetId), payload)
    }
    if (name !== 'thread.unread') return
    const change = parseUnreadChange(payload)
    if (!change) return
    const key = targetKey(desktopId, targetId)
    if (!sharedUnread.has(key)) sharedUnread.set(key, 'event')
    pulling.get(key)?.changed.add(unreadThreadKey(change.agent, change.threadId))
    const thread = { targetId, agent: change.agent, id: change.threadId }
    if (change.unread && visibleChat(useApp.getState(), thread)) {
      markRead(targetId, change.agent, change.threadId, change.failedAt)
      return
    }
    patchUnread(desktopId, (item) => (
      item.targetId === targetId && item.agent === change.agent && item.id === change.threadId ? change.unread : undefined
    ))
  })

  // 冷启动或重连时目标常晚于首次查找才连上，那次查找会跳过它；就绪后补查，不必手动下拉才看到电脑上的会话。
  const rediscoverTarget = (desktopId: string, targetId: string) => {
    const app = useApp.getState()
    if (stop || app.page !== 'workspace' || !app.eventsConnected || useWorkspace.getState().tab !== 'sessions') return
    if (useWorkspace.getState().deviceRefresh?.desktopId === desktopId) return
    const connection = app.connections.find(({ id }) => id === desktopId)
    const projects = useWorkspace.getState().projects[desktopId]?.items.filter((project) => project.targetId === targetId)
    if (connection && projects?.length) void refreshWorkspaceSessions(connection, projects, false).catch(() => undefined)
  }

  const canRefreshRecentOrder = (desktopId: string) => {
    const app = useApp.getState()
    const workspace = useWorkspace.getState()
    return !stop && app.activeId === desktopId && app.eventsConnected && app.page === 'workspace'
      && workspace.tab === 'sessions' && !!workspace.sortByRecentUpdate[desktopId]
  }
  const activityRefreshes = new WeakMap<Connection, Map<string, boolean>>()
  const stopActivity = onWorkspaceActivity((desktopId, targetId, agent) => {
    if (!canRefreshRecentOrder(desktopId)) return
    const connection = useApp.getState().connections.find(({ id }) => id === desktopId)
    if (!connection) return
    const refreshes = activityRefreshes.get(connection) ?? new Map<string, boolean>()
    activityRefreshes.set(connection, refreshes)
    const key = sessionKey(targetId, agent)
    if (refreshes.has(key)) {
      refreshes.set(key, true)
      return
    }
    void (async () => {
      try {
        // 同一目标和 Agent 的刷新串行。查询途中还有轮次完成时，再读一次最新列表。
        do {
          refreshes.set(key, false)
          const projects = useWorkspace.getState().projects[desktopId]?.items.filter((project) => project.targetId === targetId)
          if (!projects?.length) return
          await refreshWorkspaceSessions(connection, projects, false, agent).catch(() => undefined)
        } while (refreshes.get(key) && canRefreshRecentOrder(desktopId) && useApp.getState().connections.includes(connection))
      } finally {
        refreshes.delete(key)
      }
    })()
  })

  const clearViewed = () => {
    syncViewed()
    const state = useApp.getState()
    const desktopId = state.activeId
    if (!desktopId) return
    const threads = useWorkspace.getState().threads[desktopId]
    if (!threads?.some((thread) => thread.unread && visibleChat(state, thread))) return
    useWorkspace.setState((current) => ({
      threads: { ...current.threads, [desktopId]: threads.map((thread) => (
        thread.unread && visibleChat(state, thread) ? { ...thread, unread: false } : thread
      )) },
    }))
    persistWorkspace()
  }
  const onVisibility = () => {
    clearViewed()
    if (document.visibilityState === 'hidden') return
    pullThreadsUnread()
    const { activeId } = useApp.getState()
    if (activeId && canRefreshRecentOrder(activeId)) void useWorkspace.getState().loadProjects(activeId, { reuse: true })
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)

  const stopRemoved = onThreadsRemoved((desktopId, targetId, agent, ids, reason) => {
    const connection = useApp.getState().connections.find((item) => item.id === desktopId)
    const remove = () => {
      if (stop || (connection && !useApp.getState().connections.includes(connection))) return
      const threads = useWorkspace.getState().threads[desktopId]
      const retained = threads?.filter((item) => {
        if (item.targetId !== targetId || item.agent !== agent || !ids.has(item.id)) return true
        // 查询期间已经收到首条消息时保留新标题。旧缓存的占位可能来自另一种界面语言。
        return reason === 'empty' && (Boolean(item.preview.trim()) ||
          !['未命名对话', 'Untitled chat', 'Untitled session'].includes(item.title)) // i18n-ignore: 兼容中英文占位和旧版英文缓存。
      })
      if (!retained || retained.length === threads?.length) return
      useWorkspace.setState((state) => ({ threads: { ...state.threads, [desktopId]: retained } }))
      persistWorkspace()
    }
    // 首次查询可能早于旧快照返回。
    if (reason === 'empty') void storageRead.then(remove)
    else remove()
  })

  const stopFork = onThreadForked((desktopId, thread) => changeThreadPreference(desktopId, thread, { forked: true }))

  const stopLocal = onLocalThread((desktopId, targetId, thread) => {
    const app = useApp.getState()
    const { projects, threads } = useWorkspace.getState()
    const path = projectPathKey(thread.cwd)
    const project = [...(projects[desktopId]?.items ?? []), ...(app.activeId === desktopId ? app.projects : [])]
      .find((item) => item.targetId === targetId && projectPathKey(item.path) === path)
    if (!project) return
    const previous = threads[desktopId] ?? []
    const row: WorkspaceThread = { ...thread, targetId, projectId: project.id }
    const listed = previous.find((item) => workspaceThreadKey(item) === workspaceThreadKey(row))
    if (listed && hasListedTitle(listed)) return
    useWorkspace.setState({ threads: { ...threads, [desktopId]: mergeThreads(desktopId, previous, [row], app.archivedThreads) } })
    persistWorkspace()
  })

  const unsubscribe = useApp.subscribe((now, before) => {
    if (now.activeId !== before.activeId || (before.eventsConnected && !now.eventsConnected)) {
      pulling.clear()
      sharedUnread.clear()
    }
    if (now.activeId !== before.activeId) {
      workspaceEpoch += 1
      const previous = before.activeId
      const { projects, deviceRefresh } = useWorkspace.getState()
      if (deviceRefresh && deviceRefresh.desktopId !== now.activeId) {
        // 配对连接离线时可能自动改用同一台电脑的账户连接，刷新也应跟随新线路。
        const paired = before.connections.find((item) => item.id === previous)
        const next = now.connections.find((item) => item.id === now.activeId)
        useWorkspace.setState({ deviceRefresh: next && paired?.linkedNode && paired.linkedNode === next.accountNode
          ? { ...deviceRefresh, desktopId: next.id, switched: true } : null })
      }
      const list = previous ? projects[previous] : undefined
      if (previous && list?.loading) {
        useWorkspace.setState({ projects: { ...projects, [previous]: { ...list, loading: false } } })
      }
    }
    if (now.connections !== before.connections) {
      // 重新配对换了证书指纹时，旧缓存可能属于另一台电脑，与草稿、队列一样不能带过去。
      const removed = before.connections.filter((item) => !now.connections.some((connection) => connection.id === item.id && connection.fp === item.fp))
      for (const connection of removed) clearWorkspaceSort(connection)
      const stale = now.connections.filter(({ id, fp }) => cachedFingerprints.has(id) && cachedFingerprints.get(id) !== fp)
      if (removed.length || stale.length) {
        useWorkspace.setState((state) => {
          const threads = { ...state.threads }
          const projects = { ...state.projects }
          const preferences = { ...state.preferences }
          const sortByRecentUpdate = { ...state.sortByRecentUpdate }
          const recentProjectRecency = { ...state.recentProjectRecency }
          for (const item of [...removed, ...stale]) {
            removedDesktops.add(item.id)
            cachedFingerprints.delete(item.id)
            delete threads[item.id]
            delete projects[item.id]
            delete preferences[item.id]
            delete sortByRecentUpdate[item.id]
            delete recentProjectRecency[item.id]
          }
          return { threads, projects, preferences, sortByRecentUpdate, recentProjectRecency }
        })
        persistWorkspace()
      }
      // 冷启动时连接列表和工作台并行读取，连接信息可能晚于旧的工作台快照到达。
      for (const connection of now.connections) {
        if (!before.connections.some(({ id, fp }) => id === connection.id && fp === connection.fp)) restoreWorkspaceSort(connection)
      }
    }

    if (!now.activeId) return
    const { activeId: desktopId, selectedTargetId: targetId, selectedProjectId: projectId } = now
    if (now.targets.length && (now.targets !== before.targets || desktopId !== before.activeId)) {
      const state = useWorkspace.getState()
      const list = state.projects[desktopId]
      const rows = state.threads[desktopId]
      const items = list && filterWorkspaceTargets(list.items, now.targets)
      const threads = rows && filterWorkspaceTargets(rows, now.targets)
      if ((list && items !== list.items) || threads !== rows) {
        useWorkspace.setState({
          ...(list && items ? { projects: { ...state.projects, [desktopId]: { ...list, items } } } : {}),
          ...(threads ? { threads: { ...state.threads, [desktopId]: threads } } : {}),
        })
        persistWorkspace()
      }
    }
    syncViewed()
    if (now.eventsConnected && (!before.eventsConnected || now.activeId !== before.activeId)) {
      pullThreadsUnread()
      // 断线时可能错过项目信任变更。接回已打开的项目时重新读取列表。
      if (targetId && now.activeId === before.activeId) void useWorkspace.getState().loadProjects(desktopId, { changed: true })
    }
    if (now.eventsConnected && before.eventsConnected && now.activeId === before.activeId && now.targetStates !== before.targetStates) {
      for (const [id, value] of Object.entries(now.targetStates)) {
        if (value.state !== 'ready') {
          const key = targetKey(desktopId, id)
          pulling.delete(key)
          sharedUnread.delete(key)
          continue
        }
        if (before.targetStates[id]?.state === 'ready') continue
        void pullUnread(desktopId, id)
        rediscoverTarget(desktopId, id)
      }
    }
    const listed = targetId && projectId && now.threads !== before.threads
      ? filterWorkspaceTargets(now.threads.map((thread): WorkspaceThread => ({ ...thread, targetId, projectId })), now.targets)
      : []
    const snapshots: WorkspaceThread[] = []
    const desktopThreads = useWorkspace.getState().threads[desktopId] ?? []
    for (const cached of desktopThreads) {
      const key = sessionKey(cached.targetId, cached.agent)
      const current = now.sessions[key]?.state.threads[cached.id]
      const previous = before.activeId === desktopId ? before.sessions[key]?.state.threads[cached.id] : undefined
      const currentChat = visibleChat(now, cached)
      const activity = current?.activity
      // 首次读入历史时 activity 来自最后一轮的旧结果；只有列表里还在运行的会话，读入时已结束才算新结果。
      const changed = previous ? previous.activity !== activity : cached.activity !== undefined && isActiveThread(cached.activity)
      if (currentChat && cached.unread) {
        // 只清未读，不动排序时间（0 在合并时取较大值会被忽略）。
        snapshots.push({ ...cached, unread: false, updatedAt: 0 })
      } else if (!currentChat && changed && isThreadOutcome(activity)) {
        // 支持共享未读的目标由 daemon 广播未读；这里只把会话提到前面，避免电脑已看过的又标回未读。
        const unread = sharedUnread.has(targetKey(desktopId, cached.targetId)) ? cached.unread : true
        snapshots.push({ ...cached, activity, unread, updatedAt: Date.now() })
      }
    }

    if (listed.length || snapshots.length) {
      const project = now.projects.find((item) => item.targetId === targetId && item.id === projectId)
      useWorkspace.setState((state) => {
        // 先按服务器列表校正时间，再叠加本地的已读 / 新结果标记（新结果仍会把会话提到前面）。
        const fromServer = mergeThreads(desktopId, desktopThreads, listed, now.archivedThreads, true)
        const threads = { ...state.threads, [desktopId]: mergeThreads(desktopId, fromServer, snapshots, now.archivedThreads) }
        const list = state.projects[desktopId] ?? defaultProjects
        if (!project || list.items.some((item) => item.id === project.id && item.targetId === project.targetId)) return { threads }
        return { threads, projects: { ...state.projects, [desktopId]: { ...list, items: [...list.items, project] } } }
      })
      persistWorkspace()
    }
  })
  return () => {
    stop = true
    if (refreshThreadSnapshots === refreshSnapshots) refreshThreadSnapshots = undefined
    attention.stop()
    unsubscribe()
    stopRemoved()
    stopFork()
    stopLocal()
    stopServerEvt()
    stopActivity()
    stopNewThreads()
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
  }
}

export function workspaceProject(project: Project, desktopId: string) {
  const cached = useWorkspace.getState()
  const byId = new Map<string, Project>()
  for (const item of [...useApp.getState().projects, ...(cached.projects[desktopId]?.items ?? [])]) {
    if (item.targetId === project.targetId) byId.set(item.id, item)
  }
  byId.set(project.id, project)
  const threads = (cached.threads[desktopId] ?? [])
    .filter((thread) => thread.targetId === project.targetId && thread.projectId === project.id)
  return { project, projects: [...byId.values()], threads }
}

export async function showWorkspaceProject(project: Project): Promise<void> {
  const app = useApp.getState()
  if (app.activeId) await app.selectProject(project.id, workspaceProject(project, app.activeId))
}

const AGENT_SETTINGS_WAIT_MS = 10_000

/**
 * 打开对话前向电脑核对 Agent 设置。刚连上或切换电脑时设置还没读到，不能当成电脑未开启手机终端；
 * 已读到的也可能是开启前的旧值。等待期间该行显示加载，用户改去别处或打开另一条对话时返回 false。
 */
function syncAgentSettings(thread: WorkspaceThread, desktopId: string): Promise<boolean> {
  const { page, cancelPendingNavigation } = useApp.getState()
  const known = () => {
    const { agentSettings, legacyAgentSettings } = useApp.getState()
    return !!agentSettings || legacyAgentSettings
  }
  const knownBefore = known()
  const openingThread = { desktopId, targetId: thread.targetId, agent: thread.agent, threadId: thread.id }
  cancelPendingNavigation()
  useApp.setState({ openingThread })
  return new Promise((resolve) => {
    let attempt = 0
    const finish = (current: boolean) => {
      clearTimeout(timer)
      unsubscribe()
      if (current) useApp.setState({ openingThread: null })
      resolve(current)
    }
    const load = () => {
      const id = ++attempt
      const settle = () => {
        if (id !== attempt || useApp.getState().openingThread !== openingThread) return
        const { eventsConnected, eventsError } = useApp.getState()
        // 正在重连时继续等，连上后会重新读取；已连接仍读不到或已断网时不再等。
        if (known() || eventsConnected || eventsError) finish(true)
      }
      void useApp.getState().loadAgentSettings('refresh').then(settle, settle)
    }
    const timer = setTimeout(() => finish(true), AGENT_SETTINGS_WAIT_MS)
    const unsubscribe = useApp.subscribe((state, before) => {
      if (state.openingThread !== openingThread || state.activeId !== desktopId || state.page !== page) finish(false)
      else if (!knownBefore && known()) finish(true)
      else if (state.eventsConnected && !before.eventsConnected) load()
    })
    load()
  })
}

export async function openWorkspaceThread(thread: WorkspaceThread, project: Project): Promise<boolean> {
  let app = useApp.getState()
  if (!app.activeId) return false
  if (!thread.localDraftId && !thread.terminalOnlyId && !mobileChatEnabled(app.agentSettings, project.targetId, thread.agent)
    && !canContinueInTerminal(app.agentSettings, thread.agent, false)) {
    if (!await syncAgentSettings(thread, app.activeId)) return false
    app = useApp.getState()
    if (!app.activeId) return false
    if (!app.agentSettings && !app.legacyAgentSettings) {
      toast(t('暂时读不到电脑上的 Agent 设置，请稍后重试。'), { tone: 'warn' })
      return false
    }
  }
  if (thread.terminalOnlyId) {
    // 还没有可供 CLI 续接的历史，终端消失后不能按会话 ID 再启动一次。
    const link = terminalLinkOf(useAgentTerminals.getState(), app.activeId, project.targetId, project.id, thread.agent, thread.id)
    if (link?.termId !== thread.terminalOnlyId || !canContinueInTerminal(app.agentSettings, thread.agent, false)) return false
    app.cancelPendingNavigation()
    focusTerminal(app.activeId, project, link.termId)
    return true
  }
  if (!thread.localDraftId) {
    if (!mobileChatEnabled(app.agentSettings, project.targetId, thread.agent)) {
      if (!canContinueInTerminal(app.agentSettings, thread.agent, false)) {
        toast(t('这个 Agent 只在终端中运行，请在电脑上开启手机终端后再打开。'), { tone: 'warn' })
        return false
      }
      // 终端页根据刚读取的列表接回原终端，避免关联尚未同步时重复续接。
      app.cancelPendingNavigation()
      launchTerminal(app.activeId, project, { kind: thread.agent, from: thread.id })
      return true
    }
    const terminal = terminalLinkOf(useAgentTerminals.getState(), app.activeId, project.targetId, project.id, thread.agent, thread.id)
    if (terminal) {
      app.cancelPendingNavigation()
      focusTerminal(app.activeId, project, terminal.termId)
      return true
    }
  }
  const workspace = workspaceProject(project, app.activeId)
  if (thread.localDraftId) return app.openSavedLocalDraft(thread.localDraftId, workspace)
  return app.openThread(thread.id, thread.agent, {
    ...workspace, listed: { title: thread.title, preview: thread.preview },
  })
}
