// 手机对话列表与 Agent 终端的关联：在终端里运行的会话照常出现在列表中，但点开时转到终端，
// 对话页只读，避免手机在对话里续用同一会话、与仍在运行的 CLI 同写。与电脑侧栏同一规则。
import { AGENT_CAPABILITIES, isTerminalRunning, preferredTerminalView, t, terminalSessionId, terminalThreadKey, terminalThreadLinks, type TerminalLaunchModel, type TerminalThreadLink } from '@qn/codex-client'
import type { TermActivityEvt, TermInfo, TerminalThreadInfo } from '@qn/protocol'
import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { AGENTS, hasListedTitle, isAgentKind, mobileTerminalView, type MobileAgentSettings } from './agents'
import { getGateway } from './client'
import { projectConnection, projectRpc } from './projectApi'
import { mobileAlerts, notificationsEnabled, syncTerminalNotifications, useApp } from './store'
import { subscribeTerminalEvents } from './terminalEvents'
import { readTerminalSeen, saveTerminalSeen } from './terminalPreferences'
import type { AgentKind, Project } from './types'
import { hasWorkspaceTitle, refreshTerminalThreads } from './workspace'
import { localDraftThread, visibleWorkspaceThreads, workspaceProjectKey, workspaceThreadKey, type WorkspaceThread } from './workspaceModel'

/** 有项目对话列表或对话页在显示时，按此间隔同步该项目的终端列表。 */
export const AGENT_TERMINAL_POLL_MS = 15_000
/** 首条消息已发出但列表里还没有标题时，按此间隔补读，连续几次仍没有则回到常规间隔。 */
export const TERMINAL_TITLE_RETRY_MS = 3_000
const TERMINAL_TITLE_RETRIES = 5

type TerminalRow = { thread: WorkspaceThread; kind: 'terminal' | 'newChat' | 'fork' }
type ProjectLinks = ReturnType<typeof terminalThreadLinks> & { chats: TerminalRow[]; exited: Set<string> }

// 兼容首发后仍保留 newChat 的旧目标。已有轮次的终端只给正式行提供状态。
function hasTerminalTurn({ busy, status }: Pick<TerminalThreadInfo, 'busy' | 'status'>): boolean {
  return busy === true || status?.state === 'working' || status?.state === 'done'
}

type SeenTerminals = Record<string, Record<string, true>>
type AgentTerminalsState = {
  projects: Record<string, ProjectLinks>
  /** 项目 → 本轮完成后已在手机上看过的终端。状态离开 done 时移除，下一轮完成重新提示 */
  seen: SeenTerminals
}

// 已看记录落盘：重开应用后，目标机上仍在的完成终端不再次提示。
export const useAgentTerminals = create<AgentTerminalsState>(() => ({ projects: {}, seen: readTerminalSeen() }))
useAgentTerminals.subscribe((next, previous) => {
  if (next.seen !== previous.seen) saveTerminalSeen(next.seen)
})

/** 移除不再处于完成状态的已看记录，没有变化时返回原对象。 */
function forgetSeen(seen: SeenTerminals, key: string, isDone: (termId: string) => boolean): SeenTerminals {
  const ids = Object.keys(seen[key] ?? {})
  const kept = ids.filter(isDone)
  if (kept.length === ids.length) return seen
  const { [key]: _previous, ...rest } = seen
  return kept.length ? { ...rest, [key]: Object.fromEntries(kept.map((id) => [id, true as const])) } : rest
}

const projectKey = (desktopId: string, targetId: string, projectId: string) => JSON.stringify([desktopId, targetId, projectId])

/** 读列表时附上新建 Claude 会话将用的模型与强度，电脑据此准备同规格的预热终端，新建时才能直接领取。 */
export function terminalListParams(desktopId: string | null, targetId: string): { launchModel?: TerminalLaunchModel } {
  const launchModel = desktopId ? useApp.getState().terminalLaunchModel(desktopId, targetId) : {}
  return Object.keys(launchModel).length ? { launchModel } : {}
}

/** 用最新的终端列表整体替换该项目的关联；终端页读到列表后也经这里同步。 */
export function publishProjectTerminals<T extends TerminalThreadInfo>(desktopId: string, project: Pick<Project, 'id' | 'targetId'>, terminals: readonly T[]): void {
  const key = projectKey(desktopId, project.targetId, project.id)
  const links = terminalThreadLinks(terminals)
  const exited = new Set<string>()
  const chats: ProjectLinks['chats'] = []
  for (const info of terminals) {
    const agent = info.agent
    if (!info.alive) {
      const id = terminalSessionId(info)
      if (agent && id) exited.add(terminalThreadKey(agent.kind, id))
      continue
    }
    if (!info.terminalChat || !agent?.sessionId || !isAgentKind(agent.kind)
      || !AGENT_CAPABILITIES[agent.kind].terminalChat) continue
    // 续接只更新原会话。其他终端的临时入口随目标的对话模式切换。
    if (agent.from && !agent.fork) continue
    // 与点按接管使用相同的选择规则，同一会话只展示最近启动的终端。
    if (links.running[terminalThreadKey(agent.kind, agent.sessionId)]?.termId !== info.termId) continue
    const thread = {
      id: agent.sessionId, agent: agent.kind, targetId: project.targetId, projectId: project.id,
      cwd: info.cwd, createdAt: info.startedAt, updatedAt: info.startedAt, terminalOnlyId: info.termId,
      title: agent.forkName || t('新对话'), preview: '',
    }
    const kind = agent.fork ? 'fork' : agent.newChat && !hasTerminalTurn(info) ? 'newChat' : 'terminal'
    chats.push({ thread, kind })
  }
  const done = new Set(terminals.filter(({ status }) => status?.state === 'done').map(({ termId }) => termId))
  useAgentTerminals.setState((state) => ({
    projects: { ...state.projects, [key]: { ...links, chats, exited } },
    seen: forgetSeen(state.seen, key, (termId) => done.has(termId)),
  }))
}

/** 该项目里本轮结果已在手机上看过的终端。 */
export function useSeenTerminals(desktopId: string | null, targetId: string | undefined, projectId: string | undefined): Record<string, true> | undefined {
  return useAgentTerminals((state) => desktopId && targetId && projectId ? state.seen[projectKey(desktopId, targetId, projectId)] : undefined)
}

type TerminalProject = Pick<WorkspaceThread, 'targetId' | 'projectId'>
export function terminalSeen(state: AgentTerminalsState, desktopId: string, { targetId, projectId }: TerminalProject, termId: string): boolean {
  return state.seen[projectKey(desktopId, targetId, projectId)]?.[termId] === true
}

/** 手动标记终端本轮结果是否看过。 */
export function setTerminalSeen(desktopId: string, { targetId, projectId }: TerminalProject, termId: string, seen: boolean): void {
  const key = projectKey(desktopId, targetId, projectId)
  useAgentTerminals.setState((state) => {
    if ((state.seen[key]?.[termId] === true) === seen) return state
    return { seen: seen ? { ...state.seen, [key]: { ...state.seen[key], [termId]: true } } : forgetSeen(state.seen, key, (id) => id !== termId) }
  })
}

/** 终端或其只读对话页正在显示：本轮完成的结果记为看过。应用在后台时等回到前台再记。 */
export function useMarkTerminalSeen(desktopId: string | null, targetId: string | undefined, projectId: string | undefined,
  termId: string | undefined, done: boolean): void {
  const foreground = useApp((s) => s.foregroundSince)
  useEffect(() => {
    if (notificationsEnabled() && foreground !== null && desktopId && targetId && projectId && termId) {
      mobileAlerts.opened({ desktopId, targetId, projectId, termId })
    }
  }, [foreground, desktopId, targetId, projectId, termId])
  useEffect(() => {
    if (!desktopId || !targetId || !projectId || !termId || !done) return
    const mark = () => {
      if (document.visibilityState === 'hidden') return
      setTerminalSeen(desktopId, { targetId, projectId }, termId, true)
    }
    mark()
    document.addEventListener('visibilitychange', mark)
    return () => document.removeEventListener('visibilitychange', mark)
  }, [desktopId, targetId, projectId, termId, done])
}

// 终端聊天只为尚未首发的新聊天和分支显示临时入口。
function showPendingChat(settings: MobileAgentSettings, targetId: string, agent: AgentKind, kind?: TerminalRow['kind']): boolean {
  const prefs = settings.agents[targetId]?.[agent]
  const view = mobileTerminalView(settings, targetId, agent)
  if (prefs?.enabled === false || view === 'sdk') return false
  return preferredTerminalView(agent, view) !== 'chat' || kind !== 'terminal'
}

/** 没有历史记录的项目没有挂载列表行，无法靠项目轮询发现电脑新建的首个终端。 */
function useTerminalChatDiscovery(projects: Project[], threads: WorkspaceThread[]): void {
  const desktopId = useApp((s) => s.activeId)
  const settings = useApp(({ eventsConnected, agentSettings }) => eventsConnected && agentSettings?.agentTerminals
    && agentSettings.terminalChatDiscovery && agentSettings.terminalEnabled !== false ? agentSettings : null)
  const targets = useApp((s) => s.targetStates)
  // 会话内容更新不重启轮询，只跟踪缺少历史的项目集合。
  const missing = useMemo(() => {
    if (!settings || !projects.length) return
    const known = new Set(threads.map(({ targetId, projectId }) => workspaceProjectKey({ targetId, id: projectId })))
    const empty = projects.filter((project) => targets[project.targetId]?.state === 'ready'
      && !known.has(workspaceProjectKey(project))
      && AGENTS.some((agent) => AGENT_CAPABILITIES[agent].terminalChat && showPendingChat(settings, project.targetId, agent)))
    if (empty.length) return JSON.stringify(empty.map(({ targetId, id }) => [targetId, id]))
  }, [settings, projects, threads, targets])
  useEffect(() => {
    if (!desktopId || !missing) return
    const connection = projectConnection(desktopId)
    if (!connection) return
    const groups = new Map<string, string[]>()
    for (const [targetId, id] of JSON.parse(missing) as [string, string][]) {
      const ids = groups.get(targetId) ?? []
      ids.push(id)
      groups.set(targetId, ids)
    }
    let current = true
    let pending = false
    const discover = async () => {
      if (pending || document.visibilityState === 'hidden') return
      pending = true
      const previous = useAgentTerminals.getState().projects
      await Promise.allSettled([...groups].map(async ([targetId, ids]) => {
        const projectIds = ids.filter((id) => !watches.has(projectKey(desktopId, targetId, id)))
        if (!projectIds.length) return
        const result = await getGateway().rpc<{ chats: { projectId: string; terminals: TerminalThreadInfo[] }[] }>(
          connection, 'mobile.term.list', { targetId, projectIds })
        if (!current || !Array.isArray(result?.chats)) return
        const byId = new Map(result.chats.map((row) => [row.projectId, row.terminals]))
        for (const id of projectIds) {
          const key = projectKey(desktopId, targetId, id)
          if (watches.has(key) || previous[key] !== useAgentTerminals.getState().projects[key]) continue
          const terminals = byId.get(id) ?? []
          if (terminals.length || previous[key]?.chats.length) publishProjectTerminals(desktopId, { targetId, id }, terminals)
          // 首条消息发出后占位行撤下，分组随之卸载，正式行由这里读出。
          const started = new Set(terminals.flatMap((info) => info.alive && info.agent && hasTerminalTurn(info) ? [info.agent.kind] : []))
          for (const agent of started) void refreshTerminalThreads(desktopId, { targetId, id }, agent).catch(() => undefined)
        }
      }))
      pending = false
    }
    void discover()
    const timer = setInterval(() => void discover(), AGENT_TERMINAL_POLL_MS)
    return () => { current = false; clearInterval(timer) }
  }, [desktopId, missing])
}

/**
 * 首条消息写入前，终端本身就是对话入口。历史到达后整行使用正式记录，避免保留临时操作限制。
 * 手机新建的对话在首条消息送达前只有本机记录，同样要列出，否则此时返回列表会找不到它。
 */
export function useVisibleWorkspaceThreads(threads: WorkspaceThread[], projects: Project[], discover = false): WorkspaceThread[] {
  useTerminalChatDiscovery(discover ? projects : [], threads)
  const desktopId = useApp((s) => s.activeId)
  const archived = useApp((s) => s.archivedThreads)
  const settings = useApp((s) => s.agentSettings)
  const connected = useApp((s) => s.eventsConnected)
  const targets = useApp((s) => s.targetStates)
  const links = useAgentTerminals((s) => s.projects)
  const localDrafts = useApp((s) => s.localDrafts)
  const fingerprint = useApp((s) => s.connections.find(({ id }) => id === s.activeId)?.fp)
  return useMemo(() => {
    const rows = new Map(threads.map((thread) => [workspaceThreadKey(thread), thread]))
    const projectKeys = new Set(projects.map(workspaceProjectKey))
    for (const draft of Object.values(localDrafts)) {
      const { pending } = draft
      if (!pending || draft.desktopId !== desktopId || draft.fp !== fingerprint || !projectKeys.has(workspaceProjectKey(draft.project))) continue
      const row = localDraftThread(draft)
      // 送达后正式行先出现，本机记录随后才删完，这期间只显示正式行。
      const sent = pending.threadId && !pending.error ? rows.get(workspaceThreadKey({ ...row, id: pending.threadId })) : undefined
      if (!sent || !hasListedTitle(sent)) rows.set(workspaceThreadKey(row), row)
    }
    if (desktopId && connected && settings?.agentTerminals && settings.terminalEnabled !== false) {
      for (const project of projects) {
        if (targets[project.targetId]?.state !== 'ready') continue
        for (const { thread: chat, kind } of links[projectKey(desktopId, project.targetId, project.id)]?.chats ?? []) {
          if (!showPendingChat(settings, project.targetId, chat.agent, kind)) continue
          const key = workspaceThreadKey(chat)
          if (!rows.has(key)) rows.set(key, chat)
        }
      }
    }
    return visibleWorkspaceThreads([...rows.values()], desktopId, archived)
  }, [threads, projects, desktopId, archived, settings, connected, targets, links, localDrafts, fingerprint])
}

export function terminalLinkOf(state: AgentTerminalsState, desktopId: string | null, targetId: string | undefined,
  projectId: string | undefined, agent: AgentKind, threadId: string | null | undefined): TerminalThreadLink | undefined {
  return desktopId && targetId && projectId && threadId
    ? state.projects[projectKey(desktopId, targetId, projectId)]?.running[terminalThreadKey(agent, threadId)] : undefined
}

/**
 * 与电脑侧栏一致，只关闭会话所在的终端，对话记录保留。
 * 归档尚无历史的占位行走同一入口；正式会话由调用方传入操作时看到的 termId。
 */
export async function closeThreadTerminal(desktopId: string, thread: WorkspaceThread, confirmed: boolean,
  termId = thread.terminalOnlyId): Promise<'closed' | 'confirm'> {
  const { targetId, projectId, agent, id, terminalOnlyId } = thread
  const project = { targetId, id: projectId }
  const key = projectKey(desktopId, targetId, projectId)
  const previous = useAgentTerminals.getState().projects[key]
  // 两次轮询之间，电脑可能已在同一终端中用 /resume 切换了会话。
  const { terminals } = await projectRpc<{ terminals: TermInfo[] }>(project, 'mobile.term.list', {}, desktopId)
  const current = useAgentTerminals.getState().projects[key]
  const session = terminalThreadKey(agent, id)
  const link = terminalThreadLinks(terminals).running[session]
  const cached = current?.running[session]
  // 换绑事件先移除占位行，running 要等下一次列表同步才会刷新。
  if (!termId || link?.termId !== termId || cached?.termId !== termId
    || (terminalOnlyId && !current?.chats.some((row) => row.thread.terminalOnlyId === termId))) {
    if (current === previous) publishProjectTerminals(desktopId, project, terminals)
    throw new Error(t('终端关联已变化，请刷新对话'))
  }
  if (!confirmed && [link, cached].some(({ status, busy }) => status?.state === 'blocked' || isTerminalRunning(status, busy))) return 'confirm'
  await projectRpc(project, 'mobile.term.close', { termId }, desktopId)
  // 只移除已关闭的终端，保留等待回包时其他终端的新状态，并使在途轮询失效。
  useAgentTerminals.setState((state) => {
    const links = state.projects[key]
    if (!links) return state
    const running = Object.fromEntries(Object.entries(links.running).filter(([, item]) => item.termId !== termId))
    const chats = links.chats.filter((row) => row.thread.terminalOnlyId !== termId)
    return { projects: { ...state.projects, [key]: { ...links, running, chats, exited: new Set(links.exited).add(session) } } }
  })
  return 'closed'
}

/** 会话所在、仍在运行的 Agent 终端。 */
export function useTerminalThreadLink(desktopId: string | null, targetId: string | undefined, projectId: string | undefined,
  agent: AgentKind, threadId: string | null | undefined): TerminalThreadLink | undefined {
  return useAgentTerminals((state) => terminalLinkOf(state, desktopId, targetId, projectId, agent, threadId))
}

/** 终端退出后，保留期内仍按终端会话提供分支操作。 */
export function useTerminalThreadExited(desktopId: string | null, thread: WorkspaceThread): boolean {
  return useAgentTerminals((state) => !!desktopId && !!state.projects[projectKey(desktopId, thread.targetId, thread.projectId)]
    ?.exited.has(terminalThreadKey(thread.agent, thread.id)))
}

/** 会话的终端是否因空闲休眠结束（daemon 保留期内）。 */
export function useTerminalThreadHibernated(desktopId: string | null, targetId: string | undefined, projectId: string | undefined,
  agent: AgentKind, threadId: string | null | undefined): boolean {
  return useAgentTerminals((state) => !!(desktopId && targetId && projectId && threadId
    && state.projects[projectKey(desktopId, targetId, projectId)]?.hibernated[terminalThreadKey(agent, threadId)]))
}

type Watch = {
  count: number
  timer?: ReturnType<typeof setInterval>
  unsubscribe?: () => void
  inflight: boolean
  /** 本轮开始后标题可能变化、结束时还要再读一次的会话 */
  unsettled: Set<string>
  /** 会话 → 尚无标题时已补读的次数 */
  retries: Map<string, number>
  retry?: ReturnType<typeof setTimeout>
  /** 正在重读对话列表，again 表示期间又有变化 */
  reading?: { again: boolean }
}
const watches = new Map<string, Watch>()

/**
 * 离开终端页后网关不再推送该终端的事件，CLI 写入的首条消息和随后生成的标题只能重读对话列表得到。
 * 没有标题、正在工作或刚结束一轮的会话才重读，空闲终端不产生请求。
 */
async function syncTitles(desktopId: string, project: Pick<Project, 'id' | 'targetId'>, watch: Watch): Promise<void> {
  if (watch.reading) {
    watch.reading.again = true
    return
  }
  const key = projectKey(desktopId, project.targetId, project.id)
  const isCurrent = () => watches.get(key) === watch && document.visibilityState !== 'hidden'
  const reading = watch.reading = { again: false }
  let untitled = false
  try {
    do {
      reading.again = false
      untitled = false
      if (!isCurrent()) return
      const agents = new Set<AgentKind>()
      for (const [session, link] of Object.entries(useAgentTerminals.getState().projects[key]?.running ?? {})) {
        const split = session.indexOf(':')
        const agent = session.slice(0, split)
        if (!isAgentKind(agent) || !AGENT_CAPABILITIES[agent].terminalChat || !hasTerminalTurn(link)) continue
        const working = isTerminalRunning(link.status, link.busy)
        const settling = watch.unsettled.has(session)
        if (working) watch.unsettled.add(session)
        else watch.unsettled.delete(session)
        const retries = watch.retries.get(session) ?? 0
        const retry = retries < TERMINAL_TITLE_RETRIES && !hasWorkspaceTitle(desktopId, project, agent, session.slice(split + 1))
        if (retry) {
          watch.retries.set(session, retries + 1)
          untitled = true
        }
        if (working || settling || retry) agents.add(agent)
      }
      for (const agent of agents) await refreshTerminalThreads(desktopId, project, agent).catch(() => undefined)
    } while (reading.again)
  } finally {
    watch.reading = undefined
  }
  clearTimeout(watch.retry)
  if (untitled && isCurrent()) watch.retry = setTimeout(() => void syncTitles(desktopId, project, watch), TERMINAL_TITLE_RETRY_MS)
}

async function syncProject(desktopId: string, project: Pick<Project, 'id' | 'targetId'>, watch: Watch): Promise<void> {
  if (watch.inflight || document.visibilityState === 'hidden') return
  watch.inflight = true
  const key = projectKey(desktopId, project.targetId, project.id)
  const previous = useAgentTerminals.getState().projects[key]?.chats
  try {
    const result = await projectRpc<{ terminals?: TermInfo[] }>(project, 'mobile.term.list', terminalListParams(desktopId, project.targetId), desktopId)
    if (Array.isArray(result?.terminals)) syncTerminalNotifications(desktopId, project.targetId, result.terminals, project.id)
    // 轮询发出后终端页可能刚新建或关闭终端，旧快照不能覆盖新列表。
    if (Array.isArray(result?.terminals) && watches.get(key) === watch && useAgentTerminals.getState().projects[key]?.chats === previous) {
      publishProjectTerminals(desktopId, project, result.terminals)
    }
    void syncTitles(desktopId, project, watch)
  } catch {
    // 未开启手机终端、目标未连接或旧电脑不支持时保持原样：列表照常按对话打开。
  } finally {
    watch.inflight = false
  }
}

/**
 * 显示某项目的对话列表或对话页时同步其 Agent 终端：电脑支持 Agent 终端且开启了手机终端才查询。
 * 多处同时显示同一项目时共用一个定时器。
 */
export function useProjectTerminalSync(project: Pick<Project, 'id' | 'targetId'> | undefined): void {
  const desktopId = useApp((s) => s.activeId)
  const connected = useApp((s) => s.eventsConnected)
  const enabled = useApp((s) => !!s.agentSettings?.agentTerminals && s.agentSettings.terminalEnabled !== false)
  const ready = useApp((s) => project ? s.targetStates[project.targetId]?.state === 'ready' : false)
  const targetId = project?.targetId
  const projectId = project?.id
  useEffect(() => {
    if (!desktopId || !targetId || !projectId || !connected || !enabled || !ready) return
    const key = projectKey(desktopId, targetId, projectId)
    const target = { id: projectId, targetId }
    let watch = watches.get(key)
    if (!watch) {
      const created: Watch = { count: 0, inflight: false, unsettled: new Set(), retries: new Map() }
      created.timer = setInterval(() => void syncProject(desktopId, target, created), AGENT_TERMINAL_POLL_MS)
      // 已接回的终端由网关推送状态翻转，先行更新，不必等下一次轮询。
      created.unsubscribe = subscribeTerminalEvents(desktopId, (event) => {
        if (event.name !== 'term.activity' || event.targetId !== targetId || event.projectId !== projectId) return
        const payload = event.payload as Partial<TermActivityEvt> | null
        if (typeof payload?.termId !== 'string' || typeof payload.busy !== 'boolean') return
        const { termId, busy, status } = payload
        useAgentTerminals.setState((state) => {
          const links = state.projects[key]
          const entry = links && Object.entries(links.running).find(([, link]) => link.termId === termId)
          if (!links || !entry) return state
          const { status: _status, ...rest } = entry[1]
          const next = { ...rest, busy, ...(status ? { status } : {}) }
          // 首发后撤销聊天占位，普通终端仍可接回。换绑时先移除旧入口，等列表同步。
          let chats = links.chats
          if (payload.agent && payload.agent.sessionId !== undefined &&
            terminalThreadKey(payload.agent.kind, payload.agent.sessionId) !== entry[0]) {
            chats = chats.filter(({ thread }) => thread.terminalOnlyId !== termId)
          } else if (hasTerminalTurn(next) || (payload.agent && !payload.agent.newChat)) {
            chats = chats.map((row) => row.thread.terminalOnlyId === termId && row.kind === 'newChat'
              ? { ...row, kind: 'terminal' } : row)
          }
          return {
            projects: { ...state.projects, [key]: { ...links, chats, running: { ...links.running, [entry[0]]: next } } },
            seen: forgetSeen(state.seen, key, (id) => id !== termId || status?.state === 'done'),
          }
        })
        // 会话换了 id（Claude 的 /clear、/resume）时重新读列表，改关联到新会话。
        if (payload.agent) void syncProject(desktopId, target, created)
        void syncTitles(desktopId, target, created)
      })
      watches.set(key, created)
      watch = created
    }
    watch.count += 1
    void syncProject(desktopId, target, watch)
    const current = watch
    return () => {
      current.count -= 1
      if (current.count > 0) return
      clearInterval(current.timer)
      clearTimeout(current.retry)
      current.unsubscribe?.()
      if (watches.get(key) === current) watches.delete(key)
    }
  }, [desktopId, targetId, projectId, connected, enabled, ready])
}
