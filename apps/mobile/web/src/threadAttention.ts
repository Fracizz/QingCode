import { useSyncExternalStore } from 'react'
import { createThreadAttentionCache } from '@qn/codex-client'
import type { AgentKind, ThreadAttentionEntry } from '@qn/protocol'
import { serverRpc } from './client'
import { useMobilePreferences } from './mobilePreferences'
import { mobileAlerts, notificationsEnabled, onServerEvt, useApp } from './store'

const cache = createThreadAttentionCache()
export const attentionScope = (desktopId: string, targetId: string) => JSON.stringify([desktopId, targetId])

export function threadAttentionFor(desktopId: string, targetId: string, agent: AgentKind, threadId: string): ThreadAttentionEntry | undefined {
  return cache.getSnapshot()[attentionScope(desktopId, targetId)]
    ?.find((entry) => entry.agent === agent && entry.threadId === threadId)
}

export function observedFailureAt(desktopId: string, targetId: string, agent: AgentKind, threadId: string): number | undefined {
  return threadAttentionFor(desktopId, targetId, agent, threadId)?.failedAt
}

export function useAttention<T>(select: (snapshot: Readonly<Record<string, readonly ThreadAttentionEntry[]>>) => T): T {
  return useSyncExternalStore(cache.subscribe, () => select(cache.getSnapshot()))
}

type ChatThread = Pick<ThreadAttentionEntry, 'agent' | 'threadId'> & { desktopId: string; targetId: string }
const NONE: readonly string[] = []

export function useDismissedQuestions(chat: ChatThread | null): readonly string[] {
  return useSyncExternalStore(cache.subscribe, () =>
    chat ? cache.dismissedQuestions(attentionScope(chat.desktopId, chat.targetId), chat) : NONE)
}

/** 关闭异步提问，电脑和手机同步。旧版电脑或目标服务不支持时抛出错误。 */
export async function dismissQuestions({ desktopId, targetId, agent, threadId }: ChatThread, questionIds: string[]): Promise<void> {
  const connection = useApp.getState().connections.find(({ id }) => id === desktopId)
  if (!connection) throw new Error('disconnected')
  await serverRpc(connection, { targetId, method: 'thread.attention.dismiss', params: { agent, threadId, questionIds } })
  cache.dismiss(attentionScope(desktopId, targetId), { agent, threadId }, questionIds)
}

export function startThreadAttention() {
  const ready = new Map<string, string>()
  let fingerprint: string | undefined
  const sync = (state: ReturnType<typeof useApp.getState>, refresh?: 'missing' | 'all') => {
    const connection = state.eventsConnected && state.connections.find(({ id }) => id === state.activeId)
    const current = connection ? connection.fp : undefined
    for (const [scope, targetId] of ready) {
      if (connection && fingerprint === current && scope === attentionScope(connection.id, targetId) && state.targetStates[targetId]?.state === 'ready') continue
      cache.disconnect(scope)
      ready.delete(scope)
    }
    fingerprint = current
    if (!connection) return
    for (const [targetId, target] of Object.entries(state.targetStates)) {
      const scope = attentionScope(connection.id, targetId)
      if (target.state !== 'ready') continue
      if (ready.has(scope) && (!refresh || (refresh === 'missing' && cache.hasSnapshot(scope)))) continue
      ready.set(scope, targetId)
      void cache.refresh(scope, () => serverRpc(connection, { targetId, method: 'thread.attention.list' }))
    }
  }
  // 断线时 cache 移除整个 scope。只有明确读到的列表（含空列表）才能撤下通知。
  let previous = cache.getSnapshot()
  const updateNotifications = (force = false) => {
    const current = cache.getSnapshot()
    const desktopId = useApp.getState().activeId
    if (desktopId && notificationsEnabled()) {
      for (const [scope, targetId] of ready) {
        const entries = current[scope]
        if (entries && cache.hasSnapshot(scope) && (force || entries !== previous[scope])) {
          mobileAlerts.attention(desktopId, targetId, entries)
        }
      }
    }
    previous = current
  }
  const unsubscribeAttention = cache.subscribe(updateNotifications)
  const unsubscribePreferences = useMobilePreferences.subscribe((now, before) => {
    if (now.chatNotifications && !before.chatNotifications) updateNotifications(true)
  })
  const unsubscribe = useApp.subscribe((now, before) => {
    if (now.eventsConnected !== before.eventsConnected || now.activeId !== before.activeId || now.connections !== before.connections ||
      now.targetStates !== before.targetStates) sync(now)
  })
  const off = onServerEvt((desktopId, targetId, name, payload) => {
    const scope = attentionScope(desktopId, targetId)
    if (!ready.has(scope)) return
    if (name === 'thread.attention.changed') cache.observe(scope, payload)
    if (name === 'server.restarted') {
      cache.disconnect(scope)
      ready.delete(scope)
      sync(useApp.getState())
    }
  })
  sync(useApp.getState())
  const stop = () => {
    unsubscribePreferences()
    unsubscribeAttention()
    unsubscribe()
    off()
    for (const scope of ready.keys()) cache.disconnect(scope)
  }
  return { stop, refresh: (mode: 'missing' | 'all') => sync(useApp.getState(), mode) }
}
