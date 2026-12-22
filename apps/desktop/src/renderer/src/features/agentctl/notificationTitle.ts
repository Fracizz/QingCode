// 系统通知的对话标题。对话列表按项目加载，项目没展开、对话由手机新建或审批来自子代理时，
// 本地查不到标题，需要向目标机补查一次。
import { sessionKey } from '../../lib/agents'
import { toThreadSummaries } from '../../lib/threads'
import { chatTitle } from '../../store/chatTitle'
import { useCodex } from '../../store/codex'
import type { ChatAddress } from '../../store/codexState'
import { agentTerminalListScopes, agentTerminalTitle, useAgentTerminals } from '../terminal/agentTerminals'
import { mainThread, terminalLink } from './openNotification'

type Title = string | null | undefined
/** load 只在本地没有标题且能向目标机补查时给出；没有它就直接显示通知。 */
export type TitleLookup = { title: Title; load?: () => Promise<Title> }

const TITLE_LENGTH = 60
/** 补查标题最多推迟通知这么久，目标机没有响应时照常提醒。 */
const LOAD_TIMEOUT_MS = 3000

/** 标题可能取自首条消息，压成一行并截断，避免撑满通知。 */
export function notificationTitle(title: Title): string | undefined {
  const chars = Array.from(title?.replace(/\s+/g, ' ').trim() ?? '')
  if (!chars.length) return undefined
  return chars.length > TITLE_LENGTH ? `${chars.slice(0, TITLE_LENGTH).join('')}…` : chars.join('')
}

/** 子代理的审批显示在主对话里，标题也用主对话的。 */
function knownChatTitle(chat: ChatAddress): string | null {
  const state = useCodex.getState()
  return chatTitle(state, { ...chat, threadId: mainThread(state, chat) })
}

async function readChatTitle(chat: ChatAddress): Promise<Title> {
  const visited = new Set<string>()
  let { threadId } = chat
  while (!visited.has(threadId)) {
    threadId = mainThread(useCodex.getState(), { ...chat, threadId })
    visited.add(threadId)
    const session = useCodex.getState().sessions[sessionKey(chat.targetId, chat.agent)]
    if (!session?.opened) return null
    // 只读元数据，不会恢复会话或启动 Agent 进程。
    const { thread } = await session.rpc.request('thread/read', { threadId, includeTurns: false,
      ...(chat.agent === 'claude' ? { qingcodeStoragePathOnly: true } : {}) })
    if (thread?.id !== threadId) return null
    // 重连后可能还不知道它是子代理，按读到的来源继续找主对话。
    const { parentThreadId } = thread
    const known = knownChatTitle({ ...chat, threadId: parentThreadId ?? threadId })
    if (known) return known
    if (!parentThreadId || parentThreadId === threadId) return toThreadSummaries([thread], chat.agent)[0]?.title
    threadId = parentThreadId
  }
  return null
}

export function lookupChatTitle(chat: ChatAddress): TitleLookup {
  const title = knownChatTitle(chat)
  if (title || !useCodex.getState().sessions[sessionKey(chat.targetId, chat.agent)]?.opened) return { title }
  return { title, load: () => readChatTitle(chat) }
}

export function lookupTerminalTitle(targetId: string, termId: string): TitleLookup {
  const title = agentTerminalTitle(targetId, termId)
  if (title) return { title }
  const { agent, threadId } = terminalLink(targetId, termId)
  if (agent && threadId) return lookupChatTitle({ targetId, agent, threadId })
  // Codex 新终端要在对话列表里找到会话才能关联。窗口最小化时不轮询列表，这里补刷一次。
  const entry = useAgentTerminals.getState().entries[targetId]?.find((item) => item.termId === termId)
  const { threadLists, currentTargetId, currentCwd, refreshThreads } = useCodex.getState()
  const scopes = entry ? agentTerminalListScopes([entry], Object.values(threadLists), targetId, currentTargetId === targetId ? currentCwd : null) : []
  if (!scopes.length) return { title }
  return {
    title,
    load: async () => {
      await Promise.all(scopes.map((cwd) => refreshThreads({ targetId, cwd }, { quiet: true })))
      return agentTerminalTitle(targetId, termId)
    },
  }
}

/** 补查失败或超时返回 undefined，通知不能因此丢失。 */
export async function loadTitle(load: () => Promise<Title>): Promise<Title> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), LOAD_TIMEOUT_MS) })
  try {
    return await Promise.race([load(), timeout])
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
