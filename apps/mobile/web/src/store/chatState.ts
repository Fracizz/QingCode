import { claudeQuotaBlocked, codexQuotaBlocked, isPathUntrusted, projectPathKey, resolveAccessMode, t, type AccessSelection, type SessionAccessMode, type SessionAccessSelection } from '@qn/codex-client'
import { accessPreferenceKey, accessSelectionOf, type AccessAddress, type AccessPref } from '../accessPrefs'
import { sessionKey } from '../agents'
import { prefsFor, type ModelPrefs } from '../models'
import type { QueuedSend, MobileTurnAccess } from '../queuedSends'
import type { AgentKind, Connection, Project } from '../types'
import type { AppState } from '../store'

export type SendAddress = AccessAddress

export const activeConnection = (state: AppState): Connection | null =>
  state.connections.find((item) => item.id === state.activeId) ?? null

export const sendKey = ({ desktopId, targetId, agent, threadId }: SendAddress): string =>
  JSON.stringify([desktopId, targetId, agent, threadId])

export function isCachedAddress(state: AppState, address: SendAddress): boolean {
  const cached = state.cachedConversation
  return !!cached && cached.desktopId === address.desktopId && cached.targetId === address.targetId &&
    cached.agent === address.agent && cached.threadId === address.threadId
}

export function selectedSendAddress(state: AppState): SendAddress | null {
  const { activeId, selectedTargetId, selectedAgent, selectedThreadId } = state
  return activeId && selectedTargetId && selectedThreadId
    ? { desktopId: activeId, targetId: selectedTargetId, agent: selectedAgent, threadId: selectedThreadId }
    : null
}

/** 某会话当前生效的模型偏好：本机记录 > 会话历史配置 > agent 默认；threadId 为 null 表示草稿。 */
export function modelPrefsOf(state: AppState, targetId: string, agent: AgentKind, threadId: string | null): ModelPrefs {
  const sessionId = sessionKey(targetId, agent)
  const view = threadId ? state.sessions[sessionId]?.state.threads[threadId] : undefined
  return prefsFor(state.modelPrefs, agent, sessionId, threadId, state.models[sessionId]?.models, view?.lastTurnConfig ?? view?.savedConfig)
}

export function selectedQueuedSends(state: AppState): QueuedSend[] | undefined {
  const address = selectedSendAddress(state)
  return address ? state.queuedSends[sendKey(address)] : undefined
}

export function storedAccess(state: AppState, address: SendAddress): AccessPref | undefined {
  const connection = state.connections.find((item) => item.id === address.desktopId)
  return connection && state.threadAccessModes[accessPreferenceKey(address, connection.fp)]
}

export function accessPreference(state: AppState, address: SendAddress): SessionAccessSelection | undefined {
  return accessSelectionOf(storedAccess(state, address))
}

export function selectedAccessPreference(state: AppState): SessionAccessSelection | undefined {
  const address = selectedSendAddress(state)
  return address ? accessPreference(state, address) : undefined
}

/** 退出计划模式后应恢复的选择。 */
export function selectedPlanReturn(state: AppState): AccessSelection {
  const address = selectedSendAddress(state)
  const pref = address ? storedAccess(state, address) : undefined
  return typeof pref === 'object' ? pref.back : 'inherit'
}

export function chatPathUntrusted(state: AppState, address = selectedSendAddress(state)): boolean {
  if (!address || address.targetId !== state.selectedTargetId) return false
  const { targetId, agent, threadId } = address
  const thread = state.threads.find((item) => item.agent === agent && item.id === threadId)
  const selected = targetId === state.selectedTargetId && threadId === state.selectedThreadId
  const cwd = thread?.cwd || (selected ? currentCwd(state) : '')
  return isPathUntrusted(state.projects.filter((item) => item.targetId === targetId && item.trusted === false)
    .map((item) => item.path), cwd)
}

export function sameDraftProject(saved: Project, current: Project): boolean {
  return saved.targetId === current.targetId && saved.id === current.id && projectPathKey(saved.path) === projectPathKey(current.path)
}

export function selectedLocalDraftProjectTrusted(state: AppState): boolean {
  const draft = state.selectedLocalDraftId ? state.localDrafts[state.selectedLocalDraftId] : undefined
  if (!draft || draft.desktopId !== state.activeId) return false
  const { targetId, path } = draft.project
  const projects = state.projects.filter((item) => item.targetId === targetId)
  const current = projects.find((item) => sameDraftProject(draft.project, item))
  return current?.trusted === true &&
    !isPathUntrusted(projects.filter((item) => item.trusted === false).map((item) => item.path), path)
}

export function selectedAccessMode(state: AppState): SessionAccessMode {
  if (chatPathUntrusted(state)) return 'default'
  return resolveAccessMode(state.selectedAgent, state.agentSettings?.globalAccessModes, selectedAccessPreference(state))
}

export function mobileTurnAccess(
  state: AppState, agent: AgentKind, selection: SessionAccessSelection = 'inherit', address?: SendAddress,
): MobileTurnAccess {
  if (agent !== 'pi' && !state.legacyAgentSettings && chatPathUntrusted(state, address)) {
    return { accessMode: 'default', inheritAccess: false }
  }
  const defaults = state.agentSettings?.globalAccessModes
  const accessMode = resolveAccessMode(agent, defaults, selection)
  const managed = agent !== 'pi' && ((selection === 'inherit' && defaults !== undefined)
    || (selection === 'default' && !state.legacyAgentSettings))
  return { accessMode, ...(managed ? { inheritAccess: selection === 'inherit' } : {}) }
}

export function displayedAccessMode(state: AppState): SessionAccessMode {
  const address = selectedSendAddress(state)
  if (!address) return 'default'
  const session = state.sessions[sessionKey(address.targetId, address.agent)]
  const active = session?.activeTurnAccess?.[address.threadId]
  if (active && active.turnId === session?.state.threads[address.threadId]?.activeTurnId) return active.mode
  return selectedAccessMode(state)
}

export function selectedCompactionStarting(state: AppState): boolean {
  const address = selectedSendAddress(state)
  return !!address && !!state.compactingThreads[sendKey(address)]
}

export function selectedCompactionBlockedReason(state: AppState): string | null {
  const address = selectedSendAddress(state)
  if (!address) return t('请先打开对话')
  if (!state.eventsConnected) return t('连接电脑后可压缩对话')
  const session = state.sessions[sessionKey(address.targetId, address.agent)]
  const thread = session?.state.threads[address.threadId]
  if (!session?.opened || !thread) return t('请先打开对话')
  if (selectedCompactionStarting(state)) return t('正在启动压缩…')
  if (thread.status === 'running' && thread.items.some((item) => item.kind === 'other' &&
    item.type === 'contextCompaction' && item.status === 'inProgress')) return t('正在压缩对话…')
  if (selectedQueuedSends(state)?.some((item) => item.compact)) return t('压缩已在排队')
  if (address.agent === 'claude' && claudeQuotaBlocked(state.claudeRateLimits[address.targetId])) return t('当前额度已用完')
  const quota = address.agent === 'codex' ? state.rateLimits[address.targetId]?.snapshot : null
  if (codexQuotaBlocked(quota)) return t('当前额度已用完')
  return null
}

/** 当前项目目录：相对路径解析、新建会话、git.diff 的 cwd 都以它为准。 */
export const currentCwd = (state: Pick<AppState, 'projects' | 'selectedProjectId'>): string =>
  state.projects.find((item) => item.id === state.selectedProjectId)?.path ?? ''
