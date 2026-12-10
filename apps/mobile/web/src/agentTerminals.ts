// 手机对话列表与 Agent 终端的关联：在终端里运行的会话照常出现在列表中，但点开时转到终端，
// 对话页只读，避免手机在对话里续用同一会话、与仍在运行的 CLI 同写。与电脑侧栏同一规则。
import { terminalThreadKey, terminalThreadLinks, type TerminalThreadLink } from '@qn/codex-client'
import type { TermInfo } from '@qn/protocol'
import { useEffect } from 'react'
import { create } from 'zustand'
import { projectRpc } from './projectApi'
import { useApp } from './store'
import { subscribeTerminalEvents } from './terminalEvents'
import type { AgentKind, Project } from './types'

/** 有项目对话列表或对话页在显示时，按此间隔同步该项目的终端列表。 */
export const AGENT_TERMINAL_POLL_MS = 15_000

type ProjectLinks = ReturnType<typeof terminalThreadLinks>
type AgentTerminalsState = { projects: Record<string, ProjectLinks> }

export const useAgentTerminals = create<AgentTerminalsState>(() => ({ projects: {} }))

const projectKey = (desktopId: string, targetId: string, projectId: string) => JSON.stringify([desktopId, targetId, projectId])

/** 用最新的终端列表整体替换该项目的关联；终端页读到列表后也经这里同步。 */
export function publishProjectTerminals(desktopId: string, project: Pick<Project, 'id' | 'targetId'>, terminals: readonly TermInfo[]): void {
  const key = projectKey(desktopId, project.targetId, project.id)
  useAgentTerminals.setState((state) => ({ projects: { ...state.projects, [key]: terminalThreadLinks(terminals) } }))
}

export function terminalLinkOf(state: AgentTerminalsState, desktopId: string | null, targetId: string | undefined,
  projectId: string | undefined, agent: AgentKind, threadId: string | null | undefined): TerminalThreadLink | undefined {
  return desktopId && targetId && projectId && threadId
    ? state.projects[projectKey(desktopId, targetId, projectId)]?.running[terminalThreadKey(agent, threadId)] : undefined
}

/** 会话所在、仍在运行的 Agent 终端。 */
export function useTerminalThreadLink(desktopId: string | null, targetId: string | undefined, projectId: string | undefined,
  agent: AgentKind, threadId: string | null | undefined): TerminalThreadLink | undefined {
  return useAgentTerminals((state) => terminalLinkOf(state, desktopId, targetId, projectId, agent, threadId))
}

/** 会话的终端是否因空闲休眠结束（daemon 保留期内）。 */
export function useTerminalThreadHibernated(desktopId: string | null, targetId: string | undefined, projectId: string | undefined,
  agent: AgentKind, threadId: string | null | undefined): boolean {
  return useAgentTerminals((state) => !!(desktopId && targetId && projectId && threadId
    && state.projects[projectKey(desktopId, targetId, projectId)]?.hibernated[terminalThreadKey(agent, threadId)]))
}

type Watch = { count: number; timer?: ReturnType<typeof setInterval>; unsubscribe?: () => void; inflight: boolean }
const watches = new Map<string, Watch>()

async function syncProject(desktopId: string, project: Pick<Project, 'id' | 'targetId'>, watch: Watch): Promise<void> {
  if (watch.inflight || document.visibilityState === 'hidden') return
  watch.inflight = true
  try {
    const result = await projectRpc<{ terminals?: TermInfo[] }>(project, 'mobile.term.list', {}, desktopId)
    if (Array.isArray(result?.terminals) && watches.get(projectKey(desktopId, project.targetId, project.id)) === watch) {
      publishProjectTerminals(desktopId, project, result.terminals)
    }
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
      const created: Watch = { count: 0, inflight: false }
      created.timer = setInterval(() => void syncProject(desktopId, target, created), AGENT_TERMINAL_POLL_MS)
      // 已接回的终端由网关推送状态翻转，先行更新，不必等下一次轮询。
      created.unsubscribe = subscribeTerminalEvents(desktopId, (event) => {
        if (event.name !== 'term.activity' || event.targetId !== targetId || event.projectId !== projectId) return
        const payload = event.payload as { termId?: unknown; busy?: unknown; status?: TerminalThreadLink['status'] } | null
        if (typeof payload?.termId !== 'string' || typeof payload.busy !== 'boolean') return
        const { termId, busy, status } = payload
        useAgentTerminals.setState((state) => {
          const links = state.projects[key]
          const entry = links && Object.entries(links.running).find(([, link]) => link.termId === termId)
          if (!links || !entry) return state
          const { status: _status, ...rest } = entry[1]
          const next = { ...rest, busy, ...(status ? { status } : {}) }
          return { projects: { ...state.projects, [key]: { ...links, running: { ...links.running, [entry[0]]: next } } } }
        })
        // 会话换了 id（Claude 的 /clear、/resume）时重新读列表，改关联到新会话。
        if ((event.payload as { agent?: unknown }).agent) void syncProject(desktopId, target, created)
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
      current.unsubscribe?.()
      if (watches.get(key) === current) watches.delete(key)
    }
  }, [desktopId, targetId, projectId, connected, enabled, ready])
}
