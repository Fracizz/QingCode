// 记住主区正在看的对话，重启或更新应用后重新打开。只存目标、目录与会话标识，不存对话内容。
import type { AgentKind } from '@qn/protocol'
import { agentTerminalEntries, agentThreadKey, knownSessionId, listTerminals, samePath, useAgentTerminals } from '../features/terminal/agentTerminals'
import { currentTerminalScope, threadTerminalScope, useTerminalDock } from '../features/terminal/dockState'
import { useCodex } from './codex'
import { currentSideChat, currentThreads, isMainChat, type CodexState } from './codexState'
import { useDock } from './dock'
import { useProjects } from './projects'
import { useThreadPrefs } from './threadPrefs'
import { restoreTargetConnection, useTargets } from './targets'

const KEY = 'qn-last-conversation'
const AGENTS: readonly unknown[] = ['codex', 'claude', 'pi'] satisfies AgentKind[]

export type LastConversation = {
  targetId: string
  cwd: string
  thread?: { agent: AgentKind; threadId: string; sideThreadId?: string }
  /** 终端面板里显示的 Agent 终端；threadId 用于终端已退出时续接。 */
  terminal?: { agent: AgentKind; termId: string; threadId?: string }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object'

export function parseLastConversation(raw: string | null): LastConversation | null {
  try {
    const value: unknown = JSON.parse(raw ?? 'null')
    if (!isRecord(value) || typeof value.targetId !== 'string' || typeof value.cwd !== 'string') return null
    const { targetId, cwd, thread, terminal } = value
    const result: LastConversation = { targetId, cwd }
    if (isRecord(thread) && AGENTS.includes(thread.agent) && typeof thread.threadId === 'string') {
      result.thread = {
        agent: thread.agent as AgentKind, threadId: thread.threadId,
        ...(typeof thread.sideThreadId === 'string' ? { sideThreadId: thread.sideThreadId } : {}),
      }
    }
    if (isRecord(terminal) && AGENTS.includes(terminal.agent) && typeof terminal.termId === 'string') {
      result.terminal = {
        agent: terminal.agent as AgentKind, termId: terminal.termId,
        ...(typeof terminal.threadId === 'string' ? { threadId: terminal.threadId } : {}),
      }
    }
    return result.thread || result.terminal ? result : null
  } catch {
    return null
  }
}

export function readLastConversation(): LastConversation | null {
  try {
    return parseLastConversation(localStorage.getItem(KEY))
  } catch {
    return null
  }
}

let written: string | undefined

function write(value: LastConversation | null): void {
  const next = JSON.stringify(value)
  if (next === written) return
  written = next
  try {
    if (value) localStorage.setItem(KEY, next)
    else localStorage.removeItem(KEY)
  } catch {
    // 存储不可用时只影响下次启动。
  }
}

function openSideThreadId(state: CodexState) {
  const side = currentSideChat(state)
  return side?.open && side.forked && !side.ending ? side.threadId : undefined
}

/** 主区当前的对话；停在新对话草稿或普通 Shell 时为 null。 */
function currentConversation(): LastConversation | null {
  const codex = useCodex.getState()
  const { currentTargetId: targetId, currentCwd: cwd } = codex
  if (!targetId || !cwd) return null
  const opening = codex.openingThread?.targetId === targetId ? codex.openingThread : null
  const threadId = opening?.threadId ?? codex.currentThreadId
  const sideThreadId = !opening && openSideThreadId(codex)
  const scope = currentTerminalScope(codex)
  const dock = useTerminalDock.getState()
  const termId = !dock.openScopes.has(scope) ? undefined
    : dock.activeUsage?.scope === scope ? dock.activeUsage.termId : dock.preferences[scope]?.activeId
  const { entries, bindings } = useAgentTerminals.getState()
  const entry = termId ? entries[targetId]?.find((item) => item.termId === termId) : undefined
  if (!threadId && !entry) return null
  const sessionId = entry && knownSessionId(entry, bindings[targetId] ?? {})
  return {
    targetId, cwd,
    ...(threadId ? { thread: { agent: opening?.agent ?? codex.currentAgent, threadId, ...(sideThreadId ? { sideThreadId } : {}) } } : {}),
    ...(entry ? { terminal: { agent: entry.kind, termId: entry.termId, ...(sessionId ? { threadId: sessionId } : {}) } } : {}),
  }
}

let restoringRevision: number | undefined
// 打开失败后侧栏仍会收到其他项目的终端通知，不能由这些通知清掉尚未接回的对话。
let failedRevision: number | undefined

/** 持续记录主区对话。恢复期间的空白页不算用户离开了对话，连接失败时下次启动仍能再试。 */
export function trackLastConversation(): () => void {
  written = undefined
  const save = () => {
    const revision = useCodex.getState().composerDraftRevision
    if (restoringRevision === revision) return
    const value = currentConversation()
    if (!value && failedRevision === revision) return
    failedRevision = undefined
    write(value)
  }
  save()
  const stops = [
    // 流式输出会频繁更新会话状态，只在主区对话变化时重新计算。
    useCodex.subscribe((next, previous) => {
      if (next.currentTargetId !== previous.currentTargetId || next.currentCwd !== previous.currentCwd ||
        next.currentThreadId !== previous.currentThreadId || next.draftTerminalScope !== previous.draftTerminalScope || next.currentAgent !== previous.currentAgent ||
        next.composerDraftRevision !== previous.composerDraftRevision || next.openingThread !== previous.openingThread ||
        ((next.sideChats !== previous.sideChats || next.activeSides !== previous.activeSides) && openSideThreadId(next) !== openSideThreadId(previous))) save()
    }),
    useTerminalDock.subscribe((next, previous) => {
      if (next.openScopes !== previous.openScopes || next.preferences !== previous.preferences ||
        next.activeUsage !== previous.activeUsage) save()
    }),
    useAgentTerminals.subscribe((next, previous) => {
      if (next.entries !== previous.entries || next.bindings !== previous.bindings) save()
    }),
  ]
  return () => stops.forEach((stop) => stop())
}

/** 切到对话所在项目；项目列表可能还没读完，读完后按目录选中项目。 */
function showProject(targetId: string, cwd: string): void {
  const codex = useCodex.getState()
  if (codex.currentTargetId !== targetId || codex.currentCwd !== cwd) {
    codex.setContext(targetId, cwd, useTargets.getState().states[targetId]?.state === 'ready')
    useProjects.setState({ selectedId: null })
  }
  useProjects.getState().setActiveTarget(targetId)
}

async function restoreTerminals(targetId: string, isCurrent: () => boolean) {
  const ready = useTargets.getState().states[targetId]?.state === 'ready' || await restoreTargetConnection(targetId, false)
  if (!ready || !isCurrent()) return null
  const connection = useTargets.getState().states[targetId]
  const { revision } = useAgentTerminals.getState()
  const { terminals } = await listTerminals(targetId).catch(() => ({ terminals: null }))
  const stale = () => connection !== useTargets.getState().states[targetId] || revision !== useAgentTerminals.getState().revision
  return { stale, terminals }
}

/**
 * 主聊和终端同时请求，接回侧聊和终端前核对本次导航。即使用户又回到了同一项目，
 * 或点了新建后仍停在草稿页，旧请求也不能替用户重新选中对话。
 */
export async function restoreLastConversation({ targetId, cwd, thread, terminal }: LastConversation): Promise<void> {
  const initial = useCodex.getState()
  if (restoringRevision !== undefined || initial.currentThreadId || initial.openingThread) return
  failedRevision = undefined
  try {
    showProject(targetId, cwd)
    const opening = thread && useCodex.getState().openThread(thread.threadId, thread.agent, { restoreReadingPosition: true })
    const { composerDraftRevision } = useCodex.getState()
    restoringRevision = composerDraftRevision
    const { view } = useDock.getState()
    const isCurrent = () => {
      const state = useCodex.getState()
      return state.currentTargetId === targetId && state.currentCwd === cwd &&
        state.composerDraftRevision === composerDraftRevision && useDock.getState().view === view &&
        !useTerminalDock.getState().openScopes.has(currentTerminalScope(state))
    }
    // 查询失败不影响主聊。连接若已换代，不能按旧终端列表重开另一个进程。
    const pending = terminal && restoreTerminals(targetId, isCurrent)
    if (thread) {
      await opening
      if (!isCurrent()) return
      const state = useCodex.getState()
      if (!isMainChat(state, { targetId, ...thread })) {
        if (state.missingThread?.threadId === thread.threadId) write(null)
        else failedRevision = composerDraftRevision
        return
      }
      const key = agentThreadKey(thread.agent, thread.threadId)
      if (thread.sideThreadId && useThreadPrefs.getState().byTarget[targetId]?.sideBranches?.[key]?.includes(thread.sideThreadId) &&
        !currentSideChat(state)) state.openSideChat(undefined, thread.sideThreadId)
    }
    if (!terminal) return
    const scope = currentTerminalScope(useCodex.getState())
    const stillHere = () => isCurrent() && currentTerminalScope(useCodex.getState()) === scope
    let result = await pending
    if (!stillHere()) return
    if (result?.stale()) {
      result = await restoreTerminals(targetId, stillHere)
      if (!stillHere()) return
    }
    if (!result?.terminals || result.stale()) {
      failedRevision = composerDraftRevision
      return
    }
    const entries = agentTerminalEntries(result.terminals).filter((entry) => entry.kind === terminal.agent && samePath(entry, cwd))
    const bindings = useAgentTerminals.getState().bindings[targetId] ?? {}
    const active = entries.find((entry) => entry.termId === terminal.termId)
      ?? (terminal.threadId && entries.find((entry) => knownSessionId(entry, bindings) === terminal.threadId))
    if (active) {
      const dock = useTerminalDock.getState()
      if (thread) {
        // 终端换过 ID 时沿用原聊天的面板。已有其他归属的不抢回，避免 focus 切到项目草稿页。
        const owner = dock.owners[targetId]?.[active.termId]
        if (owner && owner !== scope) return
        if (!owner) dock.rememberOwner(targetId, active.termId, scope)
      } else if (!dock.owners[targetId]?.[active.termId] && terminal.threadId) {
        const previous = dock.owners[targetId]?.[terminal.termId]
        dock.rememberOwner(targetId, active.termId, previous ?? threadTerminalScope(targetId, cwd, terminal.agent, terminal.threadId))
      }
      dock.focus({ targetId, cwd, termId: active.termId })
      return
    }
    if (thread || !terminal.threadId) return
    // 没发过消息的终端没有会话记录，归档的会话也不在列表里，这些都不再续接。
    await useCodex.getState().refreshThreads({ targetId, cwd }, { quiet: true, navigation: true })
    const key = agentThreadKey(terminal.agent, terminal.threadId)
    if (stillHere() && !result.stale() &&
        currentThreads(useCodex.getState()).some((item) => agentThreadKey(item.agent, item.id) === key)) {
      await useCodex.getState().openThread(terminal.threadId, terminal.agent)
    }
  } catch {
    // 旧版 Server 不支持终端或连接中断，仍可从侧栏手动打开。
    failedRevision = restoringRevision
  } finally {
    restoringRevision = undefined
  }
}
