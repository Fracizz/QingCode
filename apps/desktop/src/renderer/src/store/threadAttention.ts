import { useSyncExternalStore } from 'react'
import { createThreadAttentionCache } from '@qn/codex-client'
import type { AgentKind, ThreadAttentionEntry } from '@qn/protocol'
import { call, on } from '../lib/backend'
import { useTargets } from './targets'

const cache = createThreadAttentionCache()
export const threadAttention = { subscribe: cache.subscribe, getSnapshot: cache.getSnapshot }

export function observedFailureAt(targetId: string, agent: AgentKind, threadId: string): number | undefined {
  return cache.getSnapshot()[targetId]?.find((entry) => entry.agent === agent && entry.threadId === threadId)?.failedAt
}

type ChatThread = Pick<ThreadAttentionEntry, 'agent' | 'threadId'> & { targetId: string }
const NONE: readonly string[] = []

export function useDismissedQuestions(chat: ChatThread | null | undefined): readonly string[] {
  return useSyncExternalStore(cache.subscribe, () => chat ? cache.dismissedQuestions(chat.targetId, chat) : NONE)
}

/** 关闭异步提问，电脑和手机同步。旧版目标服务不支持时抛出错误。 */
export async function dismissQuestions({ targetId, agent, threadId }: ChatThread, questionIds: string[]): Promise<void> {
  await call('server.req', { targetId, method: 'thread.attention.dismiss', params: { agent, threadId, questionIds } })
  cache.dismiss(targetId, { agent, threadId }, questionIds)
}

export function startThreadAttention(): () => void {
  const ready = new Set<string>()
  const refresh = (targetId: string) => void cache.refresh(targetId, () =>
    call('server.req', { targetId, method: 'thread.attention.list', params: {} }))
  const sync = ({ states }: ReturnType<typeof useTargets.getState>) => {
    for (const targetId of ready) {
      if (states[targetId]?.state === 'ready') continue
      ready.delete(targetId)
      cache.disconnect(targetId)
    }
    for (const [targetId, target] of Object.entries(states)) {
      if (target.state !== 'ready' || ready.has(targetId)) continue
      ready.add(targetId)
      refresh(targetId)
    }
  }
  const off = on('server.evt', ({ targetId, name, payload }) => {
    if (!ready.has(targetId)) return
    if (name === 'thread.attention.changed') cache.observe(targetId, payload)
    if (name === 'server.restarted') {
      cache.disconnect(targetId)
      refresh(targetId)
    }
  })
  const unsubscribe = useTargets.subscribe(sync)
  sync(useTargets.getState())
  return () => {
    unsubscribe()
    off()
    for (const targetId of ready) cache.disconnect(targetId)
  }
}

export function useAttention<T>(select: (snapshot: Readonly<Record<string, readonly ThreadAttentionEntry[]>>) => T): T {
  return useSyncExternalStore(cache.subscribe, () => select(cache.getSnapshot()))
}
