// 记住主区正在看的对话，重启或更新应用后重新打开。只存目标、目录与会话标识，不存对话内容。
import type { AgentKind } from '@qn/protocol'
import { agentThreadKey, knownSessionId, useAgentTerminals } from '../features/terminal/agentTerminals'
import { currentTerminalScope, useTerminalDock } from '../features/terminal/dockState'
import { serverCall } from '../features/workspace/serverCall'
import { useCodex } from './codex'
import { currentThreads } from './codexState'
import { useDock } from './dock'
import { useProjects } from './projects'
import { restoreTargetConnection, useTargets } from './targets'

const KEY = 'qn-last-conversation'
const AGENTS: readonly unknown[] = ['codex', 'claude', 'pi'] satisfies AgentKind[]

export type LastConversation = {
  targetId: string
  cwd: string
  thread?: { agent: AgentKind; threadId: string }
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
      result.thread = { agent: thread.agent as AgentKind, threadId: thread.threadId }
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

/** 主区当前的对话；停在新对话草稿或普通 Shell 时为 null。 */
function currentConversation(): LastConversation | null {
  const codex = useCodex.getState()
  const { currentTargetId: targetId, currentCwd: cwd } = codex
  if (!targetId || !cwd) return null
  const opening = codex.openingThread?.targetId === targetId ? codex.openingThread : null
  const threadId = opening?.threadId ?? codex.currentThreadId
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
    ...(threadId ? { thread: { agent: opening?.agent ?? codex.currentAgent, threadId } } : {}),
    ...(entry ? { terminal: { agent: entry.kind, termId: entry.termId, ...(sessionId ? { threadId: sessionId } : {}) } } : {}),
  }
}

let restoring = false

/** 持续记录主区对话。恢复期间的空白页不算用户离开了对话，连接失败时下次启动仍能再试。 */
export function trackLastConversation(): () => void {
  const save = () => {
    const value = currentConversation()
    if (value || !restoring) write(value)
  }
  save()
  const stops = [
    // 流式输出会频繁更新会话状态，只在主区对话变化时重新计算。
    useCodex.subscribe((next, previous) => {
      if (next.currentTargetId !== previous.currentTargetId || next.currentCwd !== previous.currentCwd ||
        next.currentThreadId !== previous.currentThreadId || next.currentAgent !== previous.currentAgent ||
        next.openingThread !== previous.openingThread) save()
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

/**
 * 重新打开上次的对话，效果与在侧栏点击该对话一致：运行中的对话接着显示进度，
 * 仍在运行的 Agent 终端直接切过去，已退出的按原会话打开。用户中途去了别处时停止恢复。
 */
export async function restoreLastConversation({ targetId, cwd, thread, terminal }: LastConversation): Promise<void> {
  const initial = useCodex.getState()
  if (restoring || initial.currentThreadId || initial.openingThread) return
  restoring = true
  try {
    showProject(targetId, cwd)
    if (thread) {
      await useCodex.getState().openThread(thread.threadId, thread.agent)
      // 对话已不在目标机上，不必每次启动都再提示一遍。
      if (useCodex.getState().missingThread?.threadId === thread.threadId) write(null)
    }
    if (!terminal) return
    const codex = useCodex.getState()
    if (codex.currentTargetId !== targetId || codex.currentCwd !== cwd ||
      (thread && codex.currentThreadId !== null && codex.currentThreadId !== thread.threadId)) return
    const { composerDraftRevision } = codex
    const scope = currentTerminalScope(codex)
    const { view } = useDock.getState()
    const isCurrent = () => {
      const state = useCodex.getState()
      return state.composerDraftRevision === composerDraftRevision && currentTerminalScope(state) === scope &&
        useDock.getState().view === view && !useTerminalDock.getState().openScopes.has(scope)
    }
    const ready = useTargets.getState().states[targetId]?.state === 'ready' || await restoreTargetConnection(targetId, false)
    if (!ready || !isCurrent()) return
    const { terminals } = await serverCall(targetId, 'term.list', {})
    if (!isCurrent()) return
    if (terminals.some((info) => info.termId === terminal.termId && info.alive)) {
      useTerminalDock.getState().focus({ targetId, cwd, termId: terminal.termId })
      return
    }
    if (thread || !terminal.threadId) return
    // 没发过消息的终端没有会话记录，归档的会话也不在列表里，这些都不再续接。
    await useCodex.getState().refreshThreads({ targetId, cwd }, { quiet: true })
    const key = agentThreadKey(terminal.agent, terminal.threadId)
    if (isCurrent() && currentThreads(useCodex.getState()).some((item) => agentThreadKey(item.agent, item.id) === key)) {
      await useCodex.getState().openThread(terminal.threadId, terminal.agent)
    }
  } catch {
    // 旧版 Server 不支持终端或连接中断：停在项目页，侧栏仍可打开对话。
  } finally {
    restoring = false
  }
}
