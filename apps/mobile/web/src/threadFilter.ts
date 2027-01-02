import { useMemo } from 'react'
import { create } from 'zustand'
import { useAgentTerminals } from './agentTerminals'
import { useApp } from './store'
import { threadAttentionFor, useAttention } from './threadAttention'
import { threadListStatus } from './threadRead'
import { threadPreferenceKey, type WorkspaceThread } from './workspaceModel'

export type ThreadFilter = 'attention' | 'running' | 'unread'

type FilterableThread = Pick<WorkspaceThread, 'targetId' | 'agent' | 'id'>
const filterKey = (thread: FilterableThread) => threadPreferenceKey(thread.targetId, thread.agent, thread.id)

/** 对话归入哪一类，与列表行上的状态一致。待处理的范围和列表顶部的待处理卡片相同。 */
export function threadFilterFor(desktopId: string, thread: WorkspaceThread): ThreadFilter | null {
  switch (threadListStatus(desktopId, thread)) {
    case 'pending':
    case 'input':
    case 'failed': return 'attention'
    case 'running':
    case 'waiting': return 'running'
    case 'unread': return 'unread'
    // 用户自己停止的不算，只算目标机意外退出造成的中断。
    case 'interrupted': return threadAttentionFor(desktopId, thread.targetId, thread.agent, thread.id)?.interrupted ? 'attention' : null
    default: return null
  }
}

/** 各对话所属的分类。只订阅分类结果，流式输出时列表不重绘。 */
export function useThreadFilters(desktopId: string | null, threads: readonly WorkspaceThread[]) {
  // 状态来自会话、待处理和终端三处，任一变化都重算。
  const read = () => desktopId ? JSON.stringify(threads.flatMap((thread) => {
    const filter = threadFilterFor(desktopId, thread)
    return filter ? [[filterKey(thread), filter]] : []
  })) : '[]'
  useAttention(read)
  useAgentTerminals(read)
  const value = useApp(read)
  return useMemo(() => {
    const byThread = new Map(JSON.parse(value) as [string, ThreadFilter][])
    const counts: Record<ThreadFilter, number> = { attention: 0, running: 0, unread: 0 }
    for (const filter of byThread.values()) counts[filter] += 1
    return { counts, filterOf: (thread: FilterableThread) => byThread.get(filterKey(thread)) }
  }, [value])
}

/** 当前筛选只在本次运行内保留：从对话返回列表后接着处理下一条，重开应用或换电脑后回到全部。 */
export const useThreadFilterChoice = create<{ desktopId: string | null; filter: ThreadFilter | null }>(() => ({ desktopId: null, filter: null }))
