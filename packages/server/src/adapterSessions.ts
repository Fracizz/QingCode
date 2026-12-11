import { AgentRpcError } from './agentRpcError'
import { scalarText, type V2Notification } from './agentV2'
import type { ArchiveStore } from './archiveStore'

/** daemon 内部：结束空闲会话的 Agent 进程而保留会话记录，供派发清理独立工作区前释放目录占用。 */
export const DELEGATION_RELEASE_METHOD = 'qingcode/thread/release'

export function assertTemporarySessionCanClose(session: {
  meta: { ephemeral?: boolean }
  turnId: string | null
  preparingTurn: boolean
}): void {
  if (!session.meta.ephemeral) throw new AgentRpcError(-32602, '仅可结束临时对话')
  if (session.turnId || session.preparingTurn) throw new AgentRpcError(-32602, '请先停止当前轮次')
}

export function setThreadArchived(
  archives: ArchiveStore,
  value: unknown,
  archived: boolean,
): V2Notification | undefined {
  const threadId = scalarText(value)
  if (!threadId) throw new AgentRpcError(-32602, 'threadId 不能为空')
  if (archives.set(threadId, archived)) {
    // 电脑和手机通过同一条通知移出或恢复会话。
    return { method: archived ? 'thread/archived' : 'thread/unarchived', params: { threadId } }
  }
}
