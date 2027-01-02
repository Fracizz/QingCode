import { isWorkingStatus, threadDisplayStatus, type ConversationState } from '@qn/codex-client'
import { sessionKey } from '../../lib/agents'
import { threadKey, type ThreadSummary } from '../../lib/threads'

type Views = ConversationState['threads']
const runningByViews = new WeakMap<Views, ReadonlySet<string>>()

// 同一 Agent 的实时状态由所有项目共用。每次增量只扫描一次已接入的会话。
function runningIds(views: Views): ReadonlySet<string> {
  const cached = runningByViews.get(views)
  if (cached) return cached
  const ids = new Set<string>()
  for (const id in views) {
    if (isWorkingStatus(threadDisplayStatus(views, id))) ids.add(id)
    // 子代理先发来事件时，父会话可能只有列表摘要，尚无正文。
    const parent = views[id]?.subagent?.parentThreadId
    if (parent && !views[parent] && isWorkingStatus(threadDisplayStatus(views, parent))) ids.add(parent)
  }
  runningByViews.set(views, ids)
  return ids
}

/** 只有列表变化时才遍历历史。切换对话、正文增量和终端活动只核对可能运行的行。 */
export function indexProjectActivity(targetId: string, threads: readonly ThreadSummary[]) {
  const byKey = new Map<string, ThreadSummary>()
  const listedRunning: ThreadSummary[] = []
  const sessions = new Map<ThreadSummary['agent'], string>()
  for (const thread of threads) {
    byKey.set(threadKey(thread.agent, thread.id), thread)
    if (thread.activity === 'running') listedRunning.push(thread)
    if (!sessions.has(thread.agent)) sessions.set(thread.agent, sessionKey(targetId, thread.agent))
  }
  return {
    byKey,
    hasRunningChat(live: Readonly<Record<string, { state: ConversationState }>>) {
      for (const thread of listedRunning) {
        const views = live[sessionKey(targetId, thread.agent)]?.state.threads
        if (isWorkingStatus(threadDisplayStatus(views, thread.id, thread.activity))) return true
      }
      for (const [agent, key] of sessions) {
        const views = live[key]?.state.threads
        if (!views) continue
        for (const id of runningIds(views)) {
          const row = byKey.get(threadKey(agent, id))
          // 只有后台任务时仍要核对列表中的待审批、待回答状态。
          if (row && isWorkingStatus(threadDisplayStatus(views, id, row.activity))) return true
        }
      }
      return false
    },
  }
}
