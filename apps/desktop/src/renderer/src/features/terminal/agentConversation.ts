// 终端对话模式的桌面入口：按“目标 × Agent”的默认对话方式决定新建对话走草稿还是终端，
// 以及对话与终端之间的分支接续。终端里的输入全部由用户发起，这里只负责按官方参数启动 CLI。
import { agentLabel, chatUnavailableMessage, newTerminalConversation, preferredTerminalView, t, terminalForkTitle } from '@qn/codex-client'
import { AGENT_CAPABILITIES, agentChatEnabled, agentConversationMode, type AgentKind, type TermAgentLaunch, type TermInfo } from '@qn/protocol'
import type { AppSettings } from '../../../../shared/backendApi'
import { configuredAgentRuntime } from '../../../../shared/agentOpenConfig'
import { useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { agentPrefs } from '../settings/settingsModel'
import { useSettings } from '../settings/settingsStore'
import { useTargets } from '../../store/targets'
import { serverCall } from '../workspace/serverCall'
import { agentThreadKey, knownSessionId, removeClosedTerminal, useAgentTerminals } from './agentTerminals'
import { useAutoAgent } from './autoAgent'
import { openDraft, pendingScope, threadTerminalScope, useTerminalDock, type TerminalFirstMessage } from './dockState'
import { terminalNewSessionModel } from './terminalModelPrefs'

/** 终端里要启动的 Agent；runtime 由 Dock 按当前设置补齐，客户端不拼命令行。 */
export type TerminalAgentRequest = Omit<TermAgentLaunch, 'runtime'>

const AGENTS: readonly AgentKind[] = ['codex', 'claude', 'pi']

/** 新建与接续走终端：Claude 只由三选一设置决定，不继承旧的对话偏好。 */
export function prefersTerminal(settings: AppSettings, targetId: string, agent: AgentKind): boolean {
  const capabilities = AGENT_CAPABILITIES[agent]
  if (capabilities.sdkChat) return !agentChatEnabled(agent, agentPrefs(settings, targetId, agent))
  return capabilities.terminalMode
    && (!capabilities.chat || agentConversationMode(agent, agentPrefs(settings, targetId, agent).conversationMode) === 'terminal')
}

/** 会话的打开方式：不提供对话的 Agent 的会话（新建、列表、历史）一律在终端里打开。 */
export function threadOpensInTerminal(agent: AgentKind, prefs?: { terminalView?: string }): boolean {
  return !agentChatEnabled(agent, prefs) && AGENT_CAPABILITIES[agent].terminalMode
}

/**
 * 在终端里打开不提供对话的 Agent 的已有会话：终端还在运行这个会话时切过去，
 * 否则按原 id 续接（claude --resume）。终端恰好已退出时同样改为续接。
 */
export function openThreadInTerminal(targetId: string, cwd: string, agent: AgentKind, threadId: string, title?: string): void {
  const resume = () => openAgentTerminal(targetId, cwd, { kind: agent, from: threadId }, title)
  const link = useAgentTerminals.getState().links[targetId]?.[agentThreadKey(agent, threadId)]
  if (!link) return resume()
  focusAgentConversation(targetId, cwd, agent, link.termId, resume)
}

/** 从对话入口接回已有终端，聊天偏好使用主区显示。 */
export function focusAgentConversation(targetId: string, cwd: string, agent: AgentKind, termId: string, onMissing?: () => void): void {
  const expanded = preferredTerminalView(agent, agentPrefs(useSettings.getState().settings, targetId, agent).terminalView) === 'chat'
  const dock = useTerminalDock.getState()
  const { entries, bindings } = useAgentTerminals.getState()
  const entry = entries[targetId]?.find((item) => item.termId === termId)
  if (entry && !dock.owners[targetId]?.[termId]) {
    const id = knownSessionId(entry, bindings[targetId] ?? {})
    dock.rememberOwner(targetId, termId, id ? threadTerminalScope(targetId, cwd, agent, id) : pendingScope(targetId, cwd, termId))
  }
  dock.focus({ targetId, cwd, termId, expanded, onMissing })
}

/** 目标上可以在终端里启动的 Agent：已启用、支持终端模式，且探测没有确认它在目标机上不可用（如未安装）。 */
export function terminalAgents(
  settings: AppSettings,
  targetId: string,
  availability?: Partial<Record<AgentKind, { state: string }>>,
): AgentKind[] {
  return AGENTS.filter((agent) => AGENT_CAPABILITIES[agent].terminalMode && agentPrefs(settings, targetId, agent).enabled
    && availability?.[agent]?.state !== 'unavailable')
}

/** term.open 的 agent 参数：带用户在设置里配置过的路径与配置目录；新建 Claude 会话按主聊天的新会话偏好带上模型与强度。 */
export function terminalAgentLaunch(settings: AppSettings, targetId: string, request: TerminalAgentRequest): TermAgentLaunch {
  const runtime = configuredAgentRuntime(request.kind, agentPrefs(settings, targetId, request.kind))
  return {
    kind: request.kind,
    ...(request.newChat ? { newChat: true } : {}),
    ...(Object.keys(runtime).length ? { runtime } : {}),
    ...(request.kind === 'claude' && !request.from ? terminalNewSessionModel(targetId) : {}),
    ...(request.from ? { from: request.from } : {}),
    ...(request.fork ? { fork: true } : {}),
    ...(request.fork && request.forkName ? { forkName: request.forkName } : {}),
    ...(request.fork && request.forkAt ? { forkAt: request.forkAt } : {}),
  }
}

/**
 * 侧栏里没有运行中终端的对话在终端里怎么接续。默认对话方式为终端、且该会话没有在对话里打开或运行时，
 * 直接续接原会话（关闭终端后再点该行即回到同一会话）；否则分出新会话，避免与对话进程同写一个会话。
 */
export function terminalResumeRequest(
  agent: AgentKind,
  threadId: string,
  state: { terminalMode: boolean; inChat: boolean },
): TerminalAgentRequest {
  return state.terminalMode && !state.inChat ? { kind: agent, from: threadId } : { kind: agent, from: threadId, fork: true }
}

/** 打开终端面板并在其中启动 Agent；终端全屏界面较大，默认最大化面板，用户可以还原。 */
export function openAgentTerminal(
  targetId: string, cwd: string, agent: TerminalAgentRequest, sourceTitle?: string, options?: { draft?: string; draftFiles?: string[]; firstMessage?: TerminalFirstMessage; initialView?: 'chat' },
): void {
  const forkName = agent.fork && AGENT_CAPABILITIES[agent.kind].terminalForkNameSince ? terminalForkTitle(sourceTitle) : undefined
  useTerminalDock.getState().openNew({ targetId, cwd, agent: forkName ? { ...agent, forkName } : agent, ...options })
}

/**
 * 新建对话的统一入口：默认对话方式为终端时改为打开终端对话，否则进入草稿。
 * 项目切换是异步的，调用方可显式传入目标与目录，避免用到切换前的旧项目。
 */
export function startConversation(options: { agent?: AgentKind; targetId?: string | null; cwd?: string | null; firstMessage?: TerminalFirstMessage } = {}): 'terminal' | 'draft' {
  useAutoAgent.setState({ request: null })
  const codex = useCodex.getState()
  const targetId = options.targetId ?? codex.currentTargetId
  const cwd = options.cwd ?? codex.currentCwd
  const agent = options.agent ?? (targetId ? codex.defaultAgentFor(targetId) : codex.currentAgent)
  const { settings, loaded } = useSettings.getState()
  if (targetId && cwd && prefersTerminal(settings, targetId, agent)) {
    openAgentTerminal(targetId, cwd, newTerminalConversation(agent, agentPrefs(settings, targetId, agent).terminalView), undefined,
      options.firstMessage && { firstMessage: options.firstMessage })
    return 'terminal'
  }
  // 未选项目时先显示欢迎页，选定项目后再启动终端。
  // 自动选择只知道程序装没装，这里马上真实启动一次。启动失败时由 useAutoAgentFallback 换到下一个可用的 Agent。
  const automatic = loaded && !options.agent && targetId && cwd && !settings.defaultAgents[targetId]
    && useTargets.getState().states[targetId]?.state === 'ready'
  openDraft(options.agent, automatic ? () => {
    useAutoAgent.setState({ request: { targetId, cwd, agent } })
    void codex.ensureOpen(targetId, agent)
  } : undefined)
  if (threadOpensInTerminal(agent, targetId ? settings.agents[targetId]?.[agent] : undefined)) useCodex.setState({ notice: t('请先选择项目，{agent} 会在项目终端中运行', { agent: agentLabel(agent) }) })
  return 'draft'
}

/** 终端→对话：从终端里的会话分出新对话，避免与仍在运行的 CLI 同写一个会话。 */
export async function continueTerminalInChat(targetId: string, cwd: string, info: TermInfo): Promise<string | null> {
  const agent = info.agent
  if (!agent) return t('这个终端没有运行 Agent')
  if (!agentChatEnabled(agent.kind, useSettings.getState().settings.agents[targetId]?.[agent.kind])) return chatUnavailableMessage()
  if (!AGENT_CAPABILITIES[agent.kind].fork) return t('当前 Agent 不支持从终端会话分出对话')
  const codex = useCodex.getState()
  if (codex.currentTargetId !== targetId || codex.currentCwd !== cwd) return t('请先切换到终端所在的项目')
  // 与侧栏共用认领结果。最后更新的会话可能属于普通聊天、另一个终端或分支的父会话。
  if (!agent.sessionId) {
    await codex.refreshThreads({ targetId, cwd })
    const latest = useCodex.getState()
    if (latest.currentTargetId !== targetId || latest.currentCwd !== cwd) return t('请先切换到终端所在的项目')
    useAgentTerminals.getState().relink(targetId)
  }
  const { entries, bindings } = useAgentTerminals.getState()
  const entry = entries[targetId]?.find((item) => item.termId === info.termId && item.startedAt === info.startedAt)
  const sessionId = entry ? knownSessionId(entry, bindings[targetId] ?? {})
    : knownSessionId({ termId: info.termId, ...agent }, {})
  if (!sessionId) return t('还没有找到终端里的对话，请先在终端里发送一条消息')
  const forked = await useCodex.getState().forkThread(sessionId, agent.kind)
  // 预设了会话 id 的 CLI 在发出第一条消息前还没有会话记录，这是最常见的失败原因。
  if (!forked) return useCodex.getState().error
    ?? (agent.sessionId ? t('从终端会话分出对话失败。终端里还没发送过消息时，请先发送一条。') : t('从终端会话分出对话失败'))
  const dock = useDock.getState()
  if (dock.view !== 'preview') dock.setView('chat')
  return null
}

/**
 * 在面板外（侧栏对话行）结束 Agent 终端：会话记录保留在目标机，侧栏随即改为灰色图标，
 * 终端面板同步移除这个标签。失败时抛出，由调用方提示。
 */
export async function endAgentTerminal(targetId: string, termId: string): Promise<void> {
  await serverCall(targetId, 'term.close', { termId })
  removeClosedTerminal(targetId, termId)
  useTerminalDock.getState().drop(targetId, termId)
}
