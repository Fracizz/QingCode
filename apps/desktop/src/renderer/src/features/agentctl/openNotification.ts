// 点击系统通知后回到对应的对话、侧聊或终端。位置在点击时才换算，期间项目或终端关联变化也能找到。
import { isAgentKind, type AgentKind } from '@qn/protocol'
import { useCodex } from '../../store/codex'
import { isMainChat, threadCwd, type ChatAddress, type CodexState } from '../../store/codexState'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { sessionKey } from '../../lib/agents'
import { threadKey } from '../../lib/threads'
import { closeBrowserPreview, useBrowserPreview } from '../../store/browserPreview'
import { closeSettings } from '../settings/dialogState'
import { focusAgentConversation } from '../terminal/agentConversation'
import { useAgentTerminals } from '../terminal/agentTerminals'
import { isTerminalDockExpanded, useTerminalDock } from '../terminal/dockState'

export type NotificationLink = { targetId: string; agent?: AgentKind; threadId?: string; termId?: string }

/** 终端通知附上当时关联的会话，终端退出后仍能打开对话。 */
export function terminalLink(targetId: string, termId: string): NotificationLink {
  const { links } = useAgentTerminals.getState()
  const key = Object.entries(links[targetId] ?? {}).find(([, link]) => link.termId === termId)?.[0]
  const split = key?.indexOf(':') ?? -1
  const agent = key?.slice(0, split)
  return { targetId, termId, ...(key && isAgentKind(agent) ? { agent, threadId: key.slice(split + 1) } : {}) }
}

function parseLink(raw: string): NotificationLink | null {
  try {
    const value = JSON.parse(raw) as Partial<NotificationLink> | null
    return value && typeof value.targetId === 'string' ? value as NotificationLink : null
  } catch {
    return null
  }
}

/** 切到目标和项目目录，与从侧栏进入一致；项目已从列表移除时按目录打开。 */
function showProject(targetId: string, cwd: string): void {
  const targets = useTargets.getState()
  if (targets.selectedId !== targetId) targets.select(targetId)
  const codex = useCodex.getState()
  if (codex.currentTargetId === targetId && codex.currentCwd === cwd) return
  const project = useProjects.getState().byTarget[targetId]?.projects.find((item) => item.path === cwd)
  if (project) void useProjects.getState().select(project)
  else codex.setContext(targetId, cwd)
}

/** 会话所在的项目目录。会话自己的 cwd 可能是子目录或工作树，优先取列出它的项目。 */
function projectCwd(state: CodexState, { targetId, agent, threadId }: ChatAddress): string | null {
  const lists = Object.values(state.threadLists).filter((list) => list.targetId === targetId && list.cwd &&
    list.threads.some((thread) => thread.agent === agent && thread.id === threadId))
  return (lists.find((list) => list.cwd === state.currentCwd) ?? lists[0])?.cwd ?? threadCwd(state, targetId, agent, threadId)
}

/** 子代理的审批显示在主对话里，逐级找到主对话。 */
export function mainThread(state: CodexState, { targetId, agent, threadId }: ChatAddress): string {
  const threads = state.sessions[sessionKey(targetId, agent)]?.state.threads ?? {}
  const visited = new Set<string>()
  let id = threadId
  while (!visited.has(id)) {
    visited.add(id)
    id = threads[id]?.subagent?.parentThreadId ?? id
  }
  return id
}

async function openChat(chat: ChatAddress): Promise<void> {
  const state = useCodex.getState()
  const { targetId, agent } = chat
  const threadId = mainThread(state, chat)
  const [sideKey, side] = Object.entries(state.sideChats).find(([, item]) => item.targetId === targetId && item.agent === agent && item.threadId === threadId) ?? []
  const main = { targetId, agent, threadId: side?.parentThreadId ?? threadId }
  const cwd = projectCwd(state, main) ?? side?.cwd
  if (!cwd) return
  showProject(targetId, cwd)
  const shown = useCodex.getState()
  // 同一对话被最大化的终端盖住时先收起终端。
  if (isTerminalDockExpanded() && isMainChat(shown, main)) useTerminalDock.getState().close()
  await shown.openThread(main.threadId, agent)
  if (!side || !sideKey) return
  const latest = useCodex.getState()
  // 打开期间用户已去别处，或侧聊已结束时不再展开。
  if (latest.openingThread || !isMainChat(latest, main)) return
  const current = latest.sideChats[sideKey]
  if (current?.threadId !== threadId) return
  if (useBrowserPreview.getState().request) closeBrowserPreview()
  if (!current.open) latest.selectSideChat(sideKey)
}

export function openNotification(raw: string): void {
  const link = parseLink(raw)
  if (!link || !useTargets.getState().targets.some((target) => target.id === link.targetId)) return
  const { targetId, termId, agent, threadId } = link
  const chat = threadId && isAgentKind(agent) ? { targetId, agent, threadId } : null
  const terminal = termId ? useAgentTerminals.getState().entries[targetId]?.find((entry) => entry.termId === termId) : undefined
  if (!terminal && !chat) return
  closeSettings()
  if (!terminal) {
    void openChat(chat!)
    return
  }
  showProject(targetId, terminal.cwd)
  focusAgentConversation(targetId, terminal.cwd, terminal.kind, terminal.termId, chat ? () => void openChat(chat) : undefined)
}
