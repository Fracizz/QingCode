import { listSlashCommands, type SlashCommandView } from './agentControls'
import type { CodexRpcLike } from './api'

const MENU_CACHE_MS = 15_000

type SessionPhase = 'opening' | 'idle' | 'running'
type Commands = {
  phase: SessionPhase
  items?: readonly SlashCommandView[]
  loadedAt?: number
  pending?: Promise<void>
}

export function createSlashCommandCache() {
  // 会话 ID 可在不同目标重名，RPC 换代后也不能沿用旧进程的命令。
  const byRpc = new WeakMap<CodexRpcLike, Map<string, Commands>>()
  const listeners = new Set<() => void>()

  return {
    items: (rpc: CodexRpcLike, threadId: string) => byRpc.get(rpc)?.get(threadId)?.items,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    load(rpc: CodexRpcLike, threadId: string, phase: SessionPhase, refresh = false): Promise<void> {
      const threads = byRpc.get(rpc) ?? new Map<string, Commands>()
      byRpc.set(rpc, threads)
      const previous = threads.get(threadId)
      if (previous?.phase === phase) {
        if (previous.pending) return previous.pending
        if (!refresh && previous.loadedAt !== undefined && Date.now() - previous.loadedAt < MENU_CACHE_MS) return Promise.resolve()
      }

      // 会话刚加载或轮次变化时，早先的请求可能读到尚未启动的进程。
      const next: Commands = { phase, items: previous?.items }
      threads.set(threadId, next)
      next.pending = listSlashCommands(rpc, threadId).then((items) => {
        if (threads.get(threadId) !== next) return
        next.items = items
        next.loadedAt = Date.now()
        for (const listener of listeners) listener()
      }).catch(() => {
        // 旧服务不支持此方法时继续展示内置命令，临时失败允许下次重试。
      }).finally(() => { next.pending = undefined })
      return next.pending
    },
  }
}

export const slashCommandCache = createSlashCommandCache()
