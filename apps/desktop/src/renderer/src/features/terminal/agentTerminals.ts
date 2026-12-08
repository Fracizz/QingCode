// 侧栏对话列表与 Agent 终端的关联：在终端里运行的会话照常出现在列表中，
// 但点击时聚焦它所在的终端，不在对话里续用同一会话，避免与仍在运行的 CLI 同写。
import type { AgentKind, TermInfo } from '@qn/protocol'
import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { sessionKey } from '../../lib/agents'
import type { ThreadSummary } from '../../lib/threads'
import { useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { serverCall } from '../workspace/serverCall'
import { terminalPathKey } from './terminalModel'

/** 目标上一个仍在运行的 Agent 终端。 */
export type AgentTerminalEntry = {
  termId: string
  cwd: string
  /** conpty 后端按 Windows 路径比较目录 */
  windows: boolean
  kind: AgentKind
  sessionId?: string
  from?: string
  fork?: boolean
  startedAt: number
}

/** 终端在列表里对应的会话：键为 `${agent}:${threadId}`。 */
export type AgentTerminalLinks = Record<string, { termId: string; cwd: string }>

/** Codex 会话与终端启动时刻比较时容许的时钟偏差（毫秒）：列表时间戳只到秒。 */
const START_SKEW_MS = 2000
/** 有 Agent 终端在运行时，按此间隔同步终端列表并刷新对话列表。 */
export const AGENT_TERMINAL_POLL_MS = 15_000

export const agentThreadKey = (agent: AgentKind, threadId: string) => `${agent}:${threadId}`

export function agentTerminalEntries(terminals: readonly TermInfo[]): AgentTerminalEntry[] {
  return terminals.flatMap((info) => info.agent && info.alive ? [{
    termId: info.termId,
    cwd: info.cwd,
    windows: info.backend === 'conpty',
    kind: info.agent.kind,
    ...(info.agent.sessionId ? { sessionId: info.agent.sessionId } : {}),
    ...(info.agent.from ? { from: info.agent.from } : {}),
    ...(info.agent.fork ? { fork: true } : {}),
    startedAt: info.startedAt,
  }] : [])
}

export function samePath(entry: Pick<AgentTerminalEntry, 'cwd' | 'windows'>, cwd: string): boolean {
  return terminalPathKey(entry.cwd, entry.windows) === terminalPathKey(cwd, entry.windows)
}

/**
 * 把终端对应到会话 id。Claude、pi 启动时已指定会话 id；Codex 直接续接时就是 from；
 * Codex 新建或分支时取同目录里终端启动后新建、且尚未被其他终端认领的最早会话。
 * 已认领的结果放在 bindings 里保持不变，避免之后出现的会话把它抢走。
 */
export function bindAgentTerminals(
  entries: readonly AgentTerminalEntry[],
  threads: readonly Pick<ThreadSummary, 'id' | 'agent' | 'cwd' | 'createdAt'>[],
  bindings: Readonly<Record<string, string>>,
): { links: AgentTerminalLinks; bindings: Record<string, string> } {
  const links: AgentTerminalLinks = {}
  const nextBindings: Record<string, string> = {}
  const claimed = new Set<string>()
  const link = (entry: AgentTerminalEntry, threadId: string) => {
    const key = agentThreadKey(entry.kind, threadId)
    claimed.add(key)
    links[key] = { termId: entry.termId, cwd: entry.cwd }
  }
  const pending: AgentTerminalEntry[] = []
  for (const entry of entries) {
    const known = entry.sessionId ?? (entry.from && !entry.fork ? entry.from : bindings[entry.termId])
    if (known) {
      link(entry, known)
      if (bindings[entry.termId] === known) nextBindings[entry.termId] = known
    } else pending.push(entry)
  }
  for (const entry of [...pending].sort((left, right) => left.startedAt - right.startedAt)) {
    const match = threads
      .filter((thread) => thread.agent === entry.kind && thread.createdAt !== undefined
        && thread.createdAt >= entry.startedAt - START_SKEW_MS && thread.id !== entry.from
        && !claimed.has(agentThreadKey(thread.agent, thread.id)) && samePath(entry, thread.cwd))
      .sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0))[0]
    if (!match) continue
    link(entry, match.id)
    nextBindings[entry.termId] = match.id
  }
  return { links, bindings: nextBindings }
}

type AgentTerminalsState = {
  /** 目标 → 仍在运行的 Agent 终端 */
  entries: Record<string, AgentTerminalEntry[]>
  /** 目标 → Codex 终端已认领的会话 */
  bindings: Record<string, Record<string, string>>
  /** 目标 → 列表行与终端的关联 */
  links: Record<string, AgentTerminalLinks>
  /** 递增后立即重新同步，用于终端面板新建或关闭标签之后 */
  revision: number
  setEntries: (targetId: string, entries: AgentTerminalEntry[]) => void
  relink: (targetId: string) => void
  bump: () => void
}

/** 目标上已加载的会话；本客户端在对话里创建或打开过的 Codex 会话不参与终端认领。 */
function targetThreads(targetId: string): ThreadSummary[] {
  const { threadLists, sessions } = useCodex.getState()
  const prefix = JSON.stringify([targetId]).slice(0, -1) + ','
  const opened = sessions[sessionKey(targetId, 'codex')]?.state.threads ?? {}
  return Object.entries(threadLists).flatMap(([key, list]) => key.startsWith(prefix) ? list.threads : [])
    .filter((thread) => thread.agent !== 'codex' || !(thread.id in opened))
}

export const useAgentTerminals = create<AgentTerminalsState>((set, get) => ({
  entries: {},
  bindings: {},
  links: {},
  revision: 0,
  setEntries: (targetId, entries) => {
    set((state) => ({ entries: { ...state.entries, [targetId]: entries } }))
    get().relink(targetId)
  },
  relink: (targetId) => {
    const state = get()
    const { links, bindings } = bindAgentTerminals(state.entries[targetId] ?? [], targetThreads(targetId), state.bindings[targetId] ?? {})
    if (JSON.stringify(links) === JSON.stringify(state.links[targetId] ?? {})
      && JSON.stringify(bindings) === JSON.stringify(state.bindings[targetId] ?? {})) return
    set({ links: { ...state.links, [targetId]: links }, bindings: { ...state.bindings, [targetId]: bindings } })
  },
  bump: () => set((state) => ({ revision: state.revision + 1 })),
}))

/**
 * 终端 → 关联会话的标题。会话在 CLI 里重命名（如 Claude 的 /rename）后，
 * 对话列表刷新时标题随之更新，终端标签据此跟随。
 */
export function agentTerminalTitles(
  links: AgentTerminalLinks | undefined,
  threads: readonly Pick<ThreadSummary, 'id' | 'agent' | 'title'>[],
): Record<string, string> {
  const titles: Record<string, string> = {}
  if (!links) return titles
  for (const thread of threads) {
    const link = links[agentThreadKey(thread.agent, thread.id)]
    const title = thread.title.trim()
    if (link && title && !(link.termId in titles)) titles[link.termId] = title
  }
  return titles
}

/** 目标上各 Agent 终端对应会话的标题。 */
export function useAgentTerminalTitles(targetId: string): Record<string, string> {
  const links = useAgentTerminals((state) => state.links[targetId])
  const threadLists = useCodex((state) => state.threadLists)
  return useMemo(() => {
    const prefix = JSON.stringify([targetId]).slice(0, -1) + ','
    const threads = Object.entries(threadLists).flatMap(([key, list]) => key.startsWith(prefix) ? list.threads : [])
    return agentTerminalTitles(links, threads)
  }, [targetId, links, threadLists])
}

/** 列表行对应的运行中终端；没有时为 null。 */
export function useAgentTerminalLink(targetId: string, agent: AgentKind, threadId: string) {
  return useAgentTerminals((state) => state.links[targetId]?.[agentThreadKey(agent, threadId)] ?? null)
}

/**
 * 当前目标的 Agent 终端同步：切换项目、终端面板变化或窗口回到前台时读取终端列表；
 * 当前项目有 Agent 终端在运行时定期刷新对话列表，让 CLI 新写的会话出现在侧栏。
 */
export function useAgentTerminalSync(): void {
  const targetId = useCodex((state) => state.currentTargetId)
  const cwd = useCodex((state) => state.currentCwd)
  const ready = useTargets((state) => (targetId ? state.states[targetId]?.state === 'ready' : false))
  const revision = useAgentTerminals((state) => state.revision)

  useEffect(() => {
    // 对话列表更新后重新认领 Codex 终端的会话。
    return useCodex.subscribe((next, previous) => {
      if (next.threadLists === previous.threadLists) return
      for (const id of Object.keys(useAgentTerminals.getState().entries)) useAgentTerminals.getState().relink(id)
    })
  }, [])

  useEffect(() => {
    if (!targetId || !ready) return
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const sync = async (refresh: boolean) => {
      clearTimeout(timer)
      let entries: AgentTerminalEntry[] | null = null
      try {
        const { terminals } = await serverCall(targetId, 'term.list', {})
        entries = agentTerminalEntries(terminals)
      } catch {
        // 旧版 Server 不支持终端或连接中断：保留上次结果，下次同步再试。
      }
      if (!current) return
      if (entries) useAgentTerminals.getState().setEntries(targetId, entries)
      const active = (entries ?? useAgentTerminals.getState().entries[targetId] ?? [])
        .filter((entry) => !cwd || samePath(entry, cwd))
      if (refresh && active.length && cwd) void useCodex.getState().refreshThreads({ targetId, cwd })
      if (active.length && !document.hidden) timer = setTimeout(() => void sync(true), AGENT_TERMINAL_POLL_MS)
    }
    const onVisible = () => {
      if (!document.hidden) void sync(true)
    }
    void sync(revision > 0)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      current = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [targetId, cwd, ready, revision])
}
