import { attentionStatus, isTerminalRunning, t, terminalThreadStatus, type SessionStatus } from '@qn/codex-client'
import { setTerminalSeen, terminalLinkOf, terminalSeen, useAgentTerminals } from './agentTerminals'
import { sessionKey } from './agents'
import { serverRpc } from './client'
import { errorCode } from './state'
import { mobileAlerts, useApp } from './store'
import { observedFailureAt, threadAttentionFor } from './threadAttention'
import { toast } from './toast'
import { patchUnread } from './workspace'
import { recentThreadStatus, threadPreferenceKey, type WorkspaceThread } from './workspaceModel'

const BATCH_SIZE = 8
const UNDO_DURATION_MS = 6000
const TOAST_KEY = 'thread-read'
/** 旧版 daemon 或网关没有共享未读接口，标记只保留在手机本地。 */
const UNSUPPORTED_CODES = new Set(['method', 'forbidden', 'unknown_method', 'method_not_found', '-32601'])

const threadKey = (thread: WorkspaceThread) => threadPreferenceKey(thread.targetId, thread.agent, thread.id)

/** 对话在列表中显示的状态，与 WorkspaceThreadRow 的取值一致。 */
export function threadListStatus(desktopId: string, thread: WorkspaceThread): SessionStatus {
  const terminals = useAgentTerminals.getState()
  const link = terminalLinkOf(terminals, desktopId, thread.targetId, thread.projectId, thread.agent, thread.id)
  if (link) return terminalThreadStatus(link.status, terminalSeen(terminals, desktopId, thread, link.termId))
    ?? (isTerminalRunning(link.status, link.busy) ? 'running' : 'idle')
  const views = useApp.getState().sessions[sessionKey(thread.targetId, thread.agent)]?.state.threads
  return attentionStatus(threadAttentionFor(desktopId, thread.targetId, thread.agent, thread.id), recentThreadStatus(thread, views))
}

/**
 * 列表中显示「有新结果」且目标已连接的对话。失败、待审批和待回答另有标记，不算在内；
 * 离线目标写不回状态，重连后会恢复未读，也不算。
 */
export function unreadResultThreads(desktopId: string, threads: WorkspaceThread[]): WorkspaceThread[] {
  const { eventsConnected, targetStates } = useApp.getState()
  if (!eventsConnected) return []
  const found = new Map<string, WorkspaceThread>()
  for (const thread of threads) {
    if (targetStates[thread.targetId]?.state === 'ready' && threadListStatus(desktopId, thread) === 'unread') found.set(threadKey(thread), thread)
  }
  return [...found.values()]
}

/** 先改本地再回写目标机，返回回写成功的对话；失败的恢复原标记。 */
async function writeUnread(desktopId: string, threads: WorkspaceThread[], unread: boolean, clearFailure: boolean): Promise<WorkspaceThread[]> {
  const connection = useApp.getState().connections.find(({ id }) => id === desktopId)
  if (!connection) return []
  const apply = (rows: WorkspaceThread[], value: boolean) => {
    const keys = new Set(rows.map(threadKey))
    if (keys.size) patchUnread(desktopId, (thread) => keys.has(threadKey(thread)) ? value : undefined)
  }
  apply(threads, unread)
  const saved: WorkspaceThread[] = []
  const failed: WorkspaceThread[] = []
  // 分批发送，避免对话多时同时占满手机到电脑的连接。
  for (let start = 0; start < threads.length; start += BATCH_SIZE) {
    await Promise.all(threads.slice(start, start + BATCH_SIZE).map(async (thread) => {
      const { targetId, agent, id: threadId } = thread
      const failedAt = clearFailure ? observedFailureAt(desktopId, targetId, agent, threadId) : undefined
      try {
        await serverRpc(connection, { targetId, method: 'thread.unread.set',
          params: { agent, threadId, unread, ...(failedAt !== undefined ? { failedAt } : {}) } })
        saved.push(thread)
      } catch (error) {
        (UNSUPPORTED_CODES.has(errorCode(error)) ? saved : failed).push(thread)
      }
    }))
  }
  apply(failed, !unread)
  return saved
}

/** 终端对话的完成标记只存在手机本地；同一对话原先还有共享未读时，两处一起改，撤销也只还原这些。 */
async function changeUnread(desktopId: string, threads: WorkspaceThread[], unread: boolean, clearFailure = false): Promise<WorkspaceThread[]> {
  const terminals = useAgentTerminals.getState()
  const linked = threads.flatMap((thread) => {
    const link = terminalLinkOf(terminals, desktopId, thread.targetId, thread.projectId, thread.agent, thread.id)
    return link?.status?.state === 'done' ? [{ thread, termId: link.termId }] : []
  })
  const localOnly = new Set(linked.filter(({ thread }) => !thread.unread).map(({ thread }) => thread))
  const shared = threads.filter((thread) => !localOnly.has(thread))
  const mark = (rows: typeof linked, seen: boolean) => {
    for (const { thread, termId } of rows) setTerminalSeen(desktopId, thread, termId, seen)
  }
  mark(linked, !unread)
  const saved = new Set([...localOnly, ...await writeUnread(desktopId, shared, unread, clearFailure)])
  mark(linked.filter(({ thread }) => !saved.has(thread)), unread)
  // 终端本地标记和旧版目标没有已读事件。回写失败时保留原提醒。
  if (!unread) {
    for (const { targetId, agent, id: threadId } of saved) mobileAlerts.resultRead({ desktopId, targetId, agent, threadId })
    for (const { thread, termId } of linked) {
      if (saved.has(thread)) mobileAlerts.resultRead({ desktopId, targetId: thread.targetId, projectId: thread.projectId, termId })
    }
  }
  return threads.filter((thread) => saved.has(thread))
}

const failureMessage = () => t('更新已读状态失败，请检查连接后重试')

/** 一键已读：只清「有新结果」，保留目标机上的失败记录。 */
export async function markResultsRead(desktopId: string, threads: WorkspaceThread[]): Promise<void> {
  const unread = unreadResultThreads(desktopId, threads)
  if (!unread.length) return
  const saved = await changeUnread(desktopId, unread, false)
  const failed = unread.length - saved.length
  if (!saved.length) {
    toast(failureMessage(), { tone: 'error', key: TOAST_KEY })
    return
  }
  toast(failed ? t('已将 {count} 个对话标为已读，{failed} 个失败', { count: saved.length, failed })
    : t('已将 {count} 个对话标为已读', { count: saved.length }), {
    tone: failed ? 'warn' : 'ok', key: TOAST_KEY, duration: UNDO_DURATION_MS,
    actionLabel: t('撤销标记'),
    onAction: () => {
      void changeUnread(desktopId, saved, true).then((restored) => {
        if (restored.length < saved.length) toast(failureMessage(), { tone: 'error', key: TOAST_KEY })
      })
    },
  })
}

/** 单条标记。与电脑右键菜单一致，标为已读时也清掉已看到的失败。 */
export async function setThreadUnread(desktopId: string, thread: WorkspaceThread, unread: boolean): Promise<void> {
  const saved = await changeUnread(desktopId, [thread], unread, !unread)
  if (!saved.length) toast(failureMessage(), { tone: 'error', key: TOAST_KEY })
}
