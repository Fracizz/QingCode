// 侧栏对话列表与 Agent 终端的关联：在终端里运行的会话照常出现在列表中，
// 但点击时聚焦它所在的终端，不在对话里续用同一会话，避免与仍在运行的 CLI 同写。
import type { AgentKind, TargetStateEvent, TermActivityEvt, TermAgentInfo, TermAgentStatus, TermInfo, TermUrlEvt } from '@qn/protocol'
import { useEffect, useMemo, useRef } from 'react'
import { create } from 'zustand'
import { terminalForkTitle } from '@qn/codex-client'
import { sessionKey } from '../../lib/agents'
import { terminalRowKey, type ThreadSummary } from '../../lib/threads'
import { useCodex } from '../../store/codex'
import { useThreadPrefs } from '../../store/threadPrefs'
import { useTargets } from '../../store/targets'
import { onServerEvt, serverCall } from '../workspace/serverCall'
import { bindTerminalGroup, releaseThreadTerminals } from './dockState'
import { terminalPathKey } from './terminalModel'
import { rememberTerminalUrl } from './terminalStatus'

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
  forkName?: string
  startedAt: number
  /** CLI 正在工作 */
  busy?: true
}

/** 终端在列表里对应的会话：键为 `${agent}:${threadId}`。 */
export type AgentTerminalLinks = Record<string, { termId: string; cwd: string }>

/** Codex 会话与终端启动时刻比较时容许的时钟偏差（毫秒）：列表时间戳只到秒。 */
const START_SKEW_MS = 2000
/** 有 Agent 终端在运行时，按此间隔同步终端列表并刷新对话列表。 */
export const AGENT_TERMINAL_POLL_MS = 15_000
/** 有终端的会话还没出现在对话列表里（刚启动、刚发出第一条消息）时，改用这个更短的间隔，让新对话及时进入列表。 */
export const AGENT_TERMINAL_FAST_POLL_MS = 3_000

export const agentThreadKey = (agent: AgentKind, threadId: string) => `${agent}:${threadId}`

/** 终端当前关联的会话 id。Codex 的认领与跟随结果在 bindings 里，优先于启动时的 from。 */
export function knownSessionId(entry: Pick<AgentTerminalEntry, 'termId' | 'kind' | 'sessionId' | 'from' | 'fork'>, bindings: Readonly<Record<string, string>>): string | undefined {
  if (entry.kind === 'codex') return bindings[entry.termId] ?? entry.sessionId ?? (entry.from && !entry.fork ? entry.from : undefined)
  return entry.sessionId ?? (entry.from && !entry.fork ? entry.from : bindings[entry.termId])
}

/** 占位行的排序键：会话已知时直接用会话键，进入列表后位置不变。 */
export function pendingTerminalOrderKey(entry: AgentTerminalEntry, bindings: Readonly<Record<string, string>>): string {
  const id = knownSessionId(entry, bindings)
  return id ? agentThreadKey(entry.kind, id) : terminalRowKey(entry.termId)
}

/** 会话尚未出现在对话列表中的 Agent 终端（会话 id 未知，或已知但列表里还没有）。 */
export function unlistedAgentTerminals(
  entries: readonly AgentTerminalEntry[],
  threads: readonly Pick<ThreadSummary, 'id' | 'agent'>[],
  bindings: Readonly<Record<string, string>>,
): AgentTerminalEntry[] {
  const listed = new Set(threads.map((thread) => agentThreadKey(thread.agent, thread.id)))
  // 同一会话被多个终端接回时，与 links 一样保留最后一个。没有 ID 的新终端仍各占一行。
  const pending = new Map<string, AgentTerminalEntry>()
  for (const entry of entries) {
    const key = pendingTerminalOrderKey(entry, bindings)
    if (!listed.has(key)) pending.set(key, entry)
  }
  return [...pending.values()]
}

/** 是否有 Agent 终端的会话尚未出现在对话列表中。 */
export function hasUnlistedAgentTerminal(
  entries: readonly AgentTerminalEntry[],
  threads: readonly Pick<ThreadSummary, 'id' | 'agent'>[],
  bindings: Readonly<Record<string, string>>,
): boolean {
  return unlistedAgentTerminals(entries, threads, bindings).length > 0
}

/**
 * 因空闲休眠退出、仍在 daemon 保留期里的 Agent 终端对应的会话键。
 * Codex 新建会话的 id 只在本端认领结果里，须在认领随终端退出被清掉之前读取。
 */
export function hibernatedThreadKeys(terminals: readonly TermInfo[], bindings: Readonly<Record<string, string>>): string[] {
  return terminals.flatMap((info) => {
    if (info.alive || info.exit?.reason !== 'hibernated' || !info.agent) return []
    const id = knownSessionId({ termId: info.termId, ...info.agent }, bindings)
    return id ? [agentThreadKey(info.agent.kind, id)] : []
  })
}

export function agentTerminalEntries(terminals: readonly TermInfo[]): AgentTerminalEntry[] {
  return terminals.flatMap((info) => info.agent && info.alive ? [{
    termId: info.termId,
    cwd: info.cwd,
    windows: info.backend === 'conpty',
    kind: info.agent.kind,
    ...(info.agent.sessionId ? { sessionId: info.agent.sessionId } : {}),
    ...(info.agent.from ? { from: info.agent.from } : {}),
    ...(info.agent.fork ? { fork: true } : {}),
    ...(info.agent.forkName ? { forkName: info.agent.forkName } : {}),
    startedAt: info.startedAt,
    ...(info.busy ? { busy: true as const } : {}),
  }] : [])
}

/** 终端里的会话换了 id（Claude 的 /clear、/resume）：改用新 id，不再沿用启动时的 from 与 fork。 */
export function followAgentSession(entries: readonly AgentTerminalEntry[], termId: string, agent: TermAgentInfo): AgentTerminalEntry[] | null {
  const index = entries.findIndex((entry) => entry.termId === termId)
  const current = entries[index]
  if (!current || current.kind !== agent.kind || current.sessionId === agent.sessionId) return null
  const { sessionId: _sessionId, from: _from, fork: _fork, forkName: _forkName, ...rest } = current
  const next: AgentTerminalEntry = {
    ...rest,
    ...(agent.sessionId ? { sessionId: agent.sessionId } : {}),
    ...(agent.from ? { from: agent.from } : {}),
    ...(agent.fork ? { fork: true } : {}),
    ...(agent.forkName ? { forkName: agent.forkName } : {}),
  }
  return entries.map((entry, i) => i === index ? next : entry)
}

export function samePath(entry: Pick<AgentTerminalEntry, 'cwd' | 'windows'>, cwd: string): boolean {
  return terminalPathKey(entry.cwd, entry.windows) === terminalPathKey(cwd, entry.windows)
}

type BindThread = Pick<ThreadSummary, 'id' | 'agent' | 'cwd' | 'createdAt' | 'source' | 'forkedFrom'>

/** 同一会话可能同时出现在项目和全局列表。秒级时间戳并列时不能靠列表顺序猜终端。 */
function uniqueByTime(threads: BindThread[], direction: 'earliest' | 'latest'): BindThread | undefined {
  const sign = direction === 'earliest' ? 1 : -1
  threads.sort((a, b) => sign * ((a.createdAt ?? 0) - (b.createdAt ?? 0)))
  const first = threads[0]
  if (!first || threads.some((thread) => thread.id !== first.id && thread.createdAt === first.createdAt)) return undefined
  return first
}

/** 首次认领只用启动后新建的 CLI 会话。旧版列表没有来源或分支字段时才用时间和目录兜底。 */
function initialCandidate(entry: AgentTerminalEntry, thread: BindThread): boolean {
  if (thread.agent !== entry.kind || thread.id === entry.from || thread.createdAt === undefined ||
    thread.createdAt < entry.startedAt - START_SKEW_MS || !samePath(entry, thread.cwd)) return false
  if (entry.kind !== 'codex') return true
  if (thread.source && thread.source !== 'cli') return false
  return !thread.forkedFrom || (entry.fork === true && thread.forkedFrom === entry.from)
}

/**
 * Codex 终端里 /new 等换了会话时的推断（Codex 交互式 CLI 没有不改用户配置的 Hook 能告知新 id）：
 * 同目录只有这一个 Codex 终端时，取它启动后新建、比当前会话更新、来源为 `cli`（交互式终端）且未被认领的最新会话。
 * 同目录有多个 Codex 终端时无法判断是哪个换了会话，不跟随；对话模式建的会话来源为 `appServer`，不会被误认。
 */
export function followCodexTerminal(
  entry: AgentTerminalEntry,
  current: string,
  entries: readonly AgentTerminalEntry[],
  threads: readonly BindThread[],
  claimed: ReadonlySet<string>,
  previousTerminals: Readonly<Record<string, true>> = {},
): string | null {
  if (entry.kind !== 'codex') return null
  if (entries.some((other) => other.termId !== entry.termId && other.kind === 'codex' && samePath(other, entry.cwd))) return null
  const currentCreated = threads.find((thread) => thread.agent === 'codex' && thread.id === current)?.createdAt ?? -Infinity
  const matches = threads
    .filter((thread) => thread.agent === 'codex' && thread.source === 'cli' && thread.id !== current
      && thread.createdAt !== undefined && thread.createdAt >= entry.startedAt - START_SKEW_MS && thread.createdAt > currentCreated
      && !previousTerminals[agentThreadKey('codex', thread.id)]
      && !claimed.has(agentThreadKey('codex', thread.id)) && samePath(entry, thread.cwd))
  return uniqueByTime(matches, 'latest')?.id ?? null
}

/**
 * 把终端对应到会话 id。Claude、pi 启动时已指定会话 id；Codex 直接续接时就是 from；
 * Codex 新建或分支时取同目录里终端启动后新建、且尚未被其他终端认领的最早会话。
 * 已认领的结果放在 bindings 里保持不变，避免之后出现的会话把它抢走；Codex 换会话时按 followCodexTerminal 跟随。
 */
export function bindAgentTerminals(
  entries: readonly AgentTerminalEntry[],
  threads: readonly BindThread[],
  bindings: Readonly<Record<string, string>>,
  previousTerminals: Readonly<Record<string, true>> = {},
): { links: AgentTerminalLinks; bindings: Record<string, string> } {
  const links: AgentTerminalLinks = {}
  const nextBindings: Record<string, string> = {}
  const claimed = new Set<string>()
  const link = (entry: AgentTerminalEntry, threadId: string) => {
    const key = agentThreadKey(entry.kind, threadId)
    claimed.add(key)
    links[key] = { termId: entry.termId, cwd: entry.cwd }
  }
  // 先把各终端已知的会话记为认领，跟随时不会抢走别的终端的会话。
  for (const entry of entries) {
    const known = knownSessionId(entry, bindings)
    if (known) claimed.add(agentThreadKey(entry.kind, known))
  }
  const pending: AgentTerminalEntry[] = []
  for (const entry of entries) {
    let known = knownSessionId(entry, bindings)
    // 同目录关闭一个 CLI 后，只剩的终端不能把刚关闭的会话当成自己的 /new。
    const followed = known ? followCodexTerminal(entry, known, entries, threads, claimed, previousTerminals) : null
    if (followed && known) {
      claimed.delete(agentThreadKey(entry.kind, known))
      known = followed
      nextBindings[entry.termId] = followed
    }
    if (known) {
      link(entry, known)
      if (bindings[entry.termId] === known) nextBindings[entry.termId] = known
    } else pending.push(entry)
  }
  for (const entry of pending.sort((left, right) => left.startedAt - right.startedAt)) {
    const candidates = threads.filter((thread) => !claimed.has(agentThreadKey(thread.agent, thread.id)) && initialCandidate(entry, thread))
    const branches = entry.fork ? candidates.filter((thread) => thread.forkedFrom === entry.from) : []
    const cli = candidates.filter((thread) => thread.source === 'cli')
    const match = uniqueByTime(branches.length ? branches : cli.length ? cli : candidates, 'earliest')
    if (match?.createdAt === undefined) continue
    // 相近时间并发启动、或先后启动但还没写出首条记录时，同一个会话可能属于任一终端。
    // 此时保留占位行，不把推测同步给其他客户端。
    const cutoff = Math.max(match.createdAt, entry.startedAt + START_SKEW_MS)
    if (entry.kind === 'codex' && pending.some((other) => other !== entry && !nextBindings[other.termId]
      && other.startedAt <= cutoff && initialCandidate(other, match))) continue
    link(entry, match.id)
    nextBindings[entry.termId] = match.id
  }
  return { links, bindings: nextBindings }
}

/** 已告知 daemon 的 Codex 会话，键为 [目标, 终端, 会话]，避免每次重新关联都重复请求。 */
const reportedCodexSessions = new Set<string>()

/**
 * Codex 终端的会话由本端推断：推断结果与 daemon 记录不同时告知 daemon（term.agentSession），
 * daemon 再经 term.activity 下发，其他电脑与手机随之关联，空闲休眠后也接续这个会话。旧 daemon 不支持时忽略。
 */
function reportCodexSessions(targetId: string, entries: readonly AgentTerminalEntry[], bindings: Readonly<Record<string, string>>): void {
  for (const entry of entries) {
    const sessionId = entry.kind === 'codex' ? bindings[entry.termId] : undefined
    if (!sessionId || sessionId === entry.sessionId) continue
    const key = JSON.stringify([targetId, entry.termId, sessionId])
    if (reportedCodexSessions.has(key)) continue
    reportedCodexSessions.add(key)
    void serverCall(targetId, 'term.agentSession', { termId: entry.termId, sessionId }).catch(() => undefined)
  }
}

type AgentTerminalsState = {
  /** 目标 → 仍在运行的 Agent 终端 */
  entries: Record<string, AgentTerminalEntry[]>
  /** 目标 → Codex 终端已认领的会话 */
  bindings: Record<string, Record<string, string>>
  /** 目标 → 列表行与终端的关联 */
  links: Record<string, AgentTerminalLinks>
  /** 目标 → 正在工作的终端；term.list 给初值，evt term.activity 实时更新 */
  busy: Record<string, Record<string, boolean>>
  /** 目标 → 终端里 Agent 的状态（含普通终端里手动运行、会自报状态的 CLI） */
  status: Record<string, Record<string, TermAgentStatus>>
  /** 目标 → 终端输出里发现的本地服务地址，旧的在前 */
  urls: Record<string, Record<string, string[]>>
  /** 目标 → 本次运行期间因空闲休眠结束的会话（键同 links），重新在终端里打开后移除 */
  hibernated: Record<string, Record<string, true>>
  /** 目标 → 本轮完成后已在界面上看过的终端；状态离开 done 时移除，下一轮完成重新提示 */
  seen: Record<string, Record<string, true>>
  /** 递增后立即重新同步，用于终端面板新建或关闭标签之后 */
  revision: number
  setEntries: (targetId: string, entries: AgentTerminalEntry[]) => void
  relink: (targetId: string) => void
  /** 终端里的会话切换后立即改关联，侧栏与标签标题跟随新会话 */
  followSession: (targetId: string, termId: string, agent: TermAgentInfo) => void
  setBusy: (targetId: string, termId: string, busy: boolean) => void
  /** 用 term.list 的结果整体替换该目标的状态与地址 */
  syncTerminals: (targetId: string, terminals: readonly TermInfo[]) => void
  setStatus: (targetId: string, termId: string, status: TermAgentStatus | undefined) => void
  /** 终端在界面上可见：已完成的结果记为看过 */
  markSeen: (targetId: string, termIds: readonly string[]) => void
  addUrl: (targetId: string, termId: string, url: string) => void
  bump: () => void
}

const SEEN_KEY = 'qn-terminal-seen'
type SeenMap = Record<string, Record<string, true>>

/** 读取落盘的已看记录；格式不对的项丢弃。 */
export function parseTerminalSeen(raw: string | null): SeenMap {
  try {
    const value: unknown = raw ? JSON.parse(raw) : null
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    const seen: SeenMap = {}
    for (const [targetId, terms] of Object.entries(value)) {
      if (!terms || typeof terms !== 'object' || Array.isArray(terms)) continue
      const ids = Object.entries(terms).filter(([, flag]) => flag === true).map(([termId]) => [termId, true as const])
      if (ids.length) seen[targetId] = Object.fromEntries(ids)
    }
    return seen
  } catch {
    return {}
  }
}

function readTerminalSeen(): SeenMap {
  try {
    return parseTerminalSeen(typeof localStorage === 'undefined' ? null : localStorage.getItem(SEEN_KEY))
  } catch {
    return {}
  }
}

function writeTerminalSeen(seen: SeenMap): void {
  // 空目标不写，文件只留仍在提示周期内的终端；终端 id 随机生成，不会与重启后的新终端撞号。
  const kept = Object.fromEntries(Object.entries(seen).filter(([, terms]) => Object.keys(terms).length > 0))
  try {
    if (typeof localStorage === 'undefined') return
    if (Object.keys(kept).length) localStorage.setItem(SEEN_KEY, JSON.stringify(kept))
    else localStorage.removeItem(SEEN_KEY)
  } catch {
    // 存储不可用时本次运行内仍记得，只是重启后会再提示一次。
  }
}

/** 只保留仍处于完成状态的已看记录。 */
export function keepSeen(seen: Readonly<Record<string, true>> | undefined, terminals: readonly TermInfo[]): Record<string, true> {
  const done = new Set(terminals.filter((info) => info.status?.state === 'done').map((info) => info.termId))
  return Object.fromEntries(Object.keys(seen ?? {}).filter((termId) => done.has(termId)).map((termId) => [termId, true as const]))
}

/** 内容相同时沿用旧引用：定时同步多数时候没有变化，换新对象会让订阅者整片重绘、卡住终端输入。 */
function keepIfEqual<T>(previous: T | undefined, next: T): T {
  return previous !== undefined && JSON.stringify(previous) === JSON.stringify(next) ? previous : next
}

/** 按目标替换一项；值未变化时返回原对象，便于 set 跳过。 */
function withTarget<T>(map: Record<string, T>, targetId: string, next: T): Record<string, T> {
  const value = keepIfEqual(map[targetId], next)
  return value === map[targetId] ? map : { ...map, [targetId]: value }
}

/** 目标上已加载的会话；本客户端在对话里创建或打开过的 Codex 会话不参与终端认领。 */
function targetThreads(targetId: string): ThreadSummary[] {
  const opened = useCodex.getState().sessions[sessionKey(targetId, 'codex')]?.state.threads ?? {}
  return loadedThreads(targetId).filter((thread) => thread.agent !== 'codex' || !(thread.id in opened))
}

/** 只在明确关闭成功时清理占位行。列表暂时断开时不能据此拆散终端组。 */
export function removeClosedTerminal(targetId: string, termId: string): void {
  const terminals = useAgentTerminals.getState()
  const entries = terminals.entries[targetId] ?? []
  const entry = entries.find((item) => item.termId === termId)
  if (entry) {
    const bindings = terminals.bindings[targetId] ?? {}
    const id = knownSessionId(entry, bindings)
    const remaining = entries.filter((item) => item !== entry)
    terminals.setEntries(targetId, remaining)
    // Claude、pi 首条消息之前已经有 ID，但还没有能重新打开这个组的历史记录。
    if (id && !remaining.some((item) => item.kind === entry.kind && knownSessionId(item, bindings) === id)
      && !loadedThreads(targetId).some((thread) => thread.agent === entry.kind && thread.id === id)) {
      releaseThreadTerminals(targetId, entry.kind, id)
    }
  }
  terminals.bump()
}

/** 目标上各对话列表已加载的全部会话。 */
function loadedThreads(targetId: string): ThreadSummary[] {
  const prefix = JSON.stringify([targetId]).slice(0, -1) + ','
  return Object.entries(useCodex.getState().threadLists).flatMap(([key, list]) => key.startsWith(prefix) ? list.threads : [])
}

export const useAgentTerminals = create<AgentTerminalsState>((set, get) => ({
  entries: {},
  bindings: {},
  links: {},
  busy: {},
  status: {},
  urls: {},
  hibernated: {},
  // 已看记录落盘：重启或升级应用后，daemon 上仍在的完成终端不该再次亮起完成标记。
  seen: readTerminalSeen(),
  revision: 0,
  setEntries: (targetId, entries) => {
    set((state) => {
      // 只改 Agent 终端的忙碌标记；普通终端里自报状态的 CLI 由 syncTerminals 与 term.activity 维护，
      // 否则两处每轮互相覆盖，状态来回变化引起整片重绘。
      const agentIds = new Set([...(state.entries[targetId] ?? []), ...entries].map((entry) => entry.termId))
      const busy = {
        ...Object.fromEntries(Object.entries(state.busy[targetId] ?? {}).filter(([termId]) => !agentIds.has(termId))),
        ...Object.fromEntries(entries.filter((entry) => entry.busy).map((entry) => [entry.termId, true])),
      }
      const next = { entries: withTarget(state.entries, targetId, entries), busy: withTarget(state.busy, targetId, busy) }
      return next.entries === state.entries && next.busy === state.busy ? state : next
    })
    get().relink(targetId)
  },
  relink: (targetId) => {
    const state = get()
    const entries = state.entries[targetId] ?? []
    const previous = state.bindings[targetId] ?? {}
    // 只有 Codex 需要跟随 CLI 换会话，其他终端已知会话时无需遍历整台主机的对话。
    const infer = entries.some((entry) => entry.kind === 'codex' || !knownSessionId(entry, previous))
    const history = useThreadPrefs.getState().byTarget[targetId]?.terminal
    const { links, bindings } = bindAgentTerminals(entries, infer ? targetThreads(targetId) : [], previous, history)
    // 记住在终端里运行过的会话，CLI 关闭后侧栏仍保留灰色终端图标。
    useThreadPrefs.getState().markTerminal(targetId, Object.keys(links))
    useThreadPrefs.getState().replaceOrderKeys(targetId,
      new Map(Object.entries(links).map(([key, { termId }]) => [terminalRowKey(termId), key])))
    const asleep = state.hibernated[targetId]
    if (asleep && Object.keys(links).some((key) => key in asleep)) {
      const rest = Object.fromEntries(Object.entries(asleep).filter(([key]) => !(key in links)))
      set({ hibernated: { ...state.hibernated, [targetId]: rest } })
    }
    for (const entry of entries) {
      const id = knownSessionId(entry, bindings)
      if (id) bindTerminalGroup(targetId, entry.cwd, entry.termId, entry.kind, id)
    }
    reportCodexSessions(targetId, entries, bindings)
    if (JSON.stringify(links) === JSON.stringify(state.links[targetId] ?? {})
      && JSON.stringify(bindings) === JSON.stringify(state.bindings[targetId] ?? {})) return
    set({ links: { ...state.links, [targetId]: links }, bindings: { ...state.bindings, [targetId]: bindings } })
  },
  followSession: (targetId, termId, agent) => {
    const next = followAgentSession(get().entries[targetId] ?? [], termId, agent)
    if (!next) return
    // daemon 给出的会话为准：丢掉本端对该终端的认领，避免旧认领盖过其他电脑告知的结果。
    const { [termId]: _binding, ...bindings } = get().bindings[targetId] ?? {}
    set((state) => ({ entries: { ...state.entries, [targetId]: next }, bindings: { ...state.bindings, [targetId]: bindings } }))
    get().relink(targetId)
  },
  setBusy: (targetId, termId, busy) => {
    if ((get().busy[targetId]?.[termId] === true) === busy) return
    set((state) => ({ busy: { ...state.busy, [targetId]: { ...state.busy[targetId], [termId]: busy } } }))
  },
  syncTerminals: (targetId, terminals) => set((state) => {
    const next = {
      hibernated: withTarget(state.hibernated, targetId, {
        ...state.hibernated[targetId],
        ...Object.fromEntries(hibernatedThreadKeys(terminals, state.bindings[targetId] ?? {}).map((key) => [key, true as const])),
      }),
      busy: withTarget(state.busy, targetId, Object.fromEntries(terminals.filter((info) => info.busy).map((info) => [info.termId, true]))),
      status: withTarget(state.status, targetId, Object.fromEntries(terminals.flatMap((info) => info.status ? [[info.termId, info.status]] : []))),
      seen: withTarget(state.seen, targetId, keepSeen(state.seen[targetId], terminals)),
      urls: withTarget(state.urls, targetId, Object.fromEntries(terminals.flatMap((info) => info.urls?.length ? [[info.termId, info.urls]] : []))),
    }
    // 全部未变时不发新状态。
    return (Object.keys(next) as Array<keyof typeof next>).every((key) => next[key] === state[key]) ? state : next
  }),
  setStatus: (targetId, termId, status) => {
    const current = get().status[targetId]?.[termId]
    if (JSON.stringify(current) === JSON.stringify(status)) return
    set((state) => {
      const { [termId]: _previous, ...rest } = state.status[targetId] ?? {}
      const next = { status: { ...state.status, [targetId]: status ? { ...rest, [termId]: status } : rest } }
      // 开始新一轮或进程退出：下次完成时重新提示。
      if (status?.state === 'done' || !state.seen[targetId]?.[termId]) return next
      const { [termId]: _seen, ...seen } = state.seen[targetId]
      return { ...next, seen: { ...state.seen, [targetId]: seen } }
    })
  },
  markSeen: (targetId, termIds) => {
    const state = get()
    const fresh = termIds.filter((termId) => state.status[targetId]?.[termId]?.state === 'done' && !state.seen[targetId]?.[termId])
    if (!fresh.length) return
    set({ seen: { ...state.seen, [targetId]: { ...state.seen[targetId], ...Object.fromEntries(fresh.map((termId) => [termId, true as const])) } } })
  },
  addUrl: (targetId, termId, url) => set((state) => ({
    urls: { ...state.urls, [targetId]: { ...state.urls[targetId], [termId]: rememberTerminalUrl(state.urls[targetId]?.[termId], url) } },
  })),
  bump: () => set((state) => ({ revision: state.revision + 1 })),
}))

useAgentTerminals.subscribe((next, previous) => {
  if (next.seen !== previous.seen) writeTerminalSeen(next.seen)
})

const pendingLists = new WeakMap<TargetStateEvent, { revision: number; request: Promise<{ terminals: TermInfo[] }> }>()

/** 重启接回、后台队列、侧栏和终端面板同时读同一目标时只发一次请求。重连或终端变动后重新读取。 */
export function listTerminals(targetId: string): Promise<{ terminals: TermInfo[] }> {
  const connection = useTargets.getState().states[targetId]
  if (connection?.state !== 'ready') return serverCall(targetId, 'term.list', {})
  const { revision } = useAgentTerminals.getState()
  const pending = pendingLists.get(connection)
  if (pending?.revision === revision) return pending.request
  const request = serverCall(targetId, 'term.list', {}).finally(() => {
    if (pendingLists.get(connection)?.request === request) pendingLists.delete(connection)
  })
  pendingLists.set(connection, { revision, request })
  return request
}

/** 终端里 Agent 的状态；没有时为 undefined。 */
export function useTerminalStatus(targetId: string, termId: string | undefined): TermAgentStatus | undefined {
  return useAgentTerminals((state) => termId ? state.status[targetId]?.[termId] : undefined)
}

/** 本轮完成的结果是否已在界面上看过。 */
export function useTerminalSeen(targetId: string, termId: string | undefined): boolean {
  return useAgentTerminals((state) => termId ? state.seen[targetId]?.[termId] === true : false)
}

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

/**
 * 会话还没进入列表的终端按启动来源起名：续接沿用原对话标题，分支在原标题后标注「分支」，
 * 免得侧栏与标签里一排「新对话」分不清。本地重命名优先；新建的终端没有来源，返回 undefined。
 */
export function pendingAgentTerminalTitle(
  entry: Pick<AgentTerminalEntry, 'kind' | 'from' | 'fork' | 'forkName'>,
  threads: readonly Pick<ThreadSummary, 'id' | 'agent' | 'title'>[],
  names: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (entry.forkName) return entry.forkName
  if (!entry.from) return undefined
  const source = names?.[agentThreadKey(entry.kind, entry.from)]?.trim()
    || threads.find((thread) => thread.agent === entry.kind && thread.id === entry.from)?.title.trim()
  if (!source) return undefined
  return entry.fork ? terminalForkTitle(source) : source
}

function collectTerminalTitles(
  targetId: string,
  links: AgentTerminalLinks | undefined,
  entries: readonly AgentTerminalEntry[] | undefined,
  names: Readonly<Record<string, string>> | undefined,
  threadLists: Readonly<Record<string, { threads: readonly ThreadSummary[] }>>,
): Record<string, string> {
  const prefix = JSON.stringify([targetId]).slice(0, -1) + ','
  const threads = Object.entries(threadLists).flatMap(([key, list]) => key.startsWith(prefix) ? list.threads : [])
  const titles = agentTerminalTitles(links, threads)
  for (const entry of entries ?? []) {
    if (entry.termId in titles) continue
    const title = pendingAgentTerminalTitle(entry, threads, names)
    if (title) titles[entry.termId] = title
  }
  return titles
}

/** 读取单个终端当前的标题，供系统通知等非界面代码使用。 */
export function agentTerminalTitle(targetId: string, termId: string): string | undefined {
  const { links, entries } = useAgentTerminals.getState()
  const names = useThreadPrefs.getState().byTarget[targetId]?.names
  return collectTerminalTitles(targetId, links[targetId], entries[targetId], names, useCodex.getState().threadLists)[termId]
}

/** 目标上各 Agent 终端的标题：已关联会话取会话标题，否则按启动来源起名。 */
export function useAgentTerminalTitles(targetId: string): Record<string, string> {
  const links = useAgentTerminals((state) => state.links[targetId])
  const entries = useAgentTerminals((state) => state.entries[targetId])
  const names = useThreadPrefs((state) => state.byTarget[targetId]?.names)
  const threadLists = useCodex((state) => state.threadLists)
  return useMemo(() => collectTerminalTitles(targetId, links, entries, names, threadLists),
    [targetId, links, entries, names, threadLists])
}

/**
 * 需要随 Agent 终端刷新的对话列表目录：目标上已加载、且有 Agent 终端在其中运行的项目列表，
 * 外加有终端在运行的当前项目（列表可能还没加载）。按列表自己的 cwd 写法返回，刷新时命中同一份缓存。
 */
export function agentTerminalListScopes(
  entries: readonly Pick<AgentTerminalEntry, 'cwd' | 'windows'>[],
  lists: readonly { targetId: string; cwd: string | null }[],
  targetId: string,
  currentCwd: string | null,
): string[] {
  const scopes: string[] = []
  const add = (path: string) => {
    if (!scopes.includes(path) && entries.some((entry) => samePath(entry, path))) scopes.push(path)
  }
  if (currentCwd) add(currentCwd)
  for (const list of lists) if (list.targetId === targetId && list.cwd) add(list.cwd)
  return scopes
}

const noEntries: AgentTerminalEntry[] = []

/**
 * 项目目录里刚启动、会话还没写进对话列表的 Agent 终端，新的在前。
 * 官方 CLI 要等用户发出第一条消息后才写会话记录，列表刷新也有间隔；侧栏先为它们显示占位行，新终端对话立即可见。
 */
export function useUnlistedAgentTerminals(
  targetId: string,
  cwd: string,
  threads: readonly Pick<ThreadSummary, 'id' | 'agent'>[],
): AgentTerminalEntry[] {
  const entries = useAgentTerminals((state) => state.entries[targetId] ?? noEntries)
  const bindings = useAgentTerminals((state) => state.bindings[targetId])
  return useMemo(() => {
    const here = entries.filter((entry) => samePath(entry, cwd))
    if (!here.length) return noEntries
    return unlistedAgentTerminals(here, threads, bindings ?? {}).sort((left, right) => right.startedAt - left.startedAt)
  }, [entries, bindings, cwd, threads])
}

/** 列表行对应的运行中终端；没有时为 null。 */
export function useAgentTerminalLink(targetId: string, agent: AgentKind, threadId: string) {
  return useAgentTerminals((state) => state.links[targetId]?.[agentThreadKey(agent, threadId)] ?? null)
}

/** 列表行的会话是否在本次运行期间因空闲休眠结束了终端。 */
export function useAgentTerminalHibernated(targetId: string, agent: AgentKind, threadId: string): boolean {
  return useAgentTerminals((state) => state.hibernated[targetId]?.[agentThreadKey(agent, threadId)] === true)
}

/** 终端里的 CLI 是否正在工作。 */
export function useAgentTerminalBusy(targetId: string, termId: string | undefined): boolean {
  return useAgentTerminals((state) => termId ? state.busy[targetId]?.[termId] === true : false)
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
  const syncedRevision = useRef(revision)

  useEffect(() => {
    const stopActivity = onServerEvt<TermActivityEvt>('term.activity', (eventTargetId, { termId, busy, status, agent }) => {
      useAgentTerminals.getState().setBusy(eventTargetId, termId, busy)
      useAgentTerminals.getState().setStatus(eventTargetId, termId, status)
      if (!agent) return
      useAgentTerminals.getState().followSession(eventTargetId, termId, agent)
      // 新会话要等对话列表刷新才有正式行与标题：立即同步一次，之后按未入列表的短间隔轮询。
      useAgentTerminals.getState().bump()
    })
    const stopUrl = onServerEvt<TermUrlEvt>('term.url', (eventTargetId, { termId, url }) => {
      useAgentTerminals.getState().addUrl(eventTargetId, termId, url)
    })
    return () => {
      stopActivity()
      stopUrl()
    }
  }, [])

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
        const { terminals } = await listTerminals(targetId)
        if (!current) return
        entries = agentTerminalEntries(terminals)
        useAgentTerminals.getState().syncTerminals(targetId, terminals)
      } catch {
        // 旧版 Server 不支持终端或连接中断：保留上次结果，下次同步再试。
      }
      if (!current) return
      syncedRevision.current = revision
      if (entries) useAgentTerminals.getState().setEntries(targetId, entries)
      const active = entries ?? useAgentTerminals.getState().entries[targetId] ?? []
      // 刷新所有运行着 Agent 终端的项目列表，不只当前项目：否则别的项目里的新终端会话一直停在「新对话」，点进去才更新。
      const scopes = agentTerminalListScopes(active, Object.values(useCodex.getState().threadLists), targetId, cwd)
      if (refresh && scopes.length) {
        await Promise.all(scopes.map((path) => useCodex.getState().refreshThreads({ targetId, cwd: path }, { quiet: true }).catch(() => undefined)))
      }
      if (!current) return
      if (active.length && !document.hidden) {
        // 只看列表已加载的项目里的终端：没有列表的项目不会显示占位行，不必为它加快轮询。
        const watched = active.filter((entry) => scopes.some((path) => samePath(entry, path)))
        const unlisted = hasUnlistedAgentTerminal(watched, loadedThreads(targetId), useAgentTerminals.getState().bindings[targetId] ?? {})
        timer = setTimeout(() => void sync(true), unlisted ? AGENT_TERMINAL_FAST_POLL_MS : AGENT_TERMINAL_POLL_MS)
      }
    }
    const onVisible = () => {
      if (!document.hidden) void sync(true)
    }
    // 只为新的终端变动立即刷新各项目对话。来回切项目时仍同步终端，不重复刷新所有对话列表。
    void sync(revision !== syncedRevision.current)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      current = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [targetId, cwd, ready, revision])
}
