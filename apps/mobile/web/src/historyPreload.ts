import type { openThreadHistory } from '@qn/codex-client'
import { mobileChatEnabled, sessionKey } from './agents'
import { getGateway } from './client'
import { makeId } from './state'
import type { AppState } from './store'
import type { AgentKind } from './types'

type Opened = Awaited<ReturnType<typeof openThreadHistory>> & { resumed: boolean }
type Thread = { targetId: string; agent: AgentKind; id: string }
type Ticket = {
  cancel: () => void
  take: (state: AppState, thread: Thread) => Promise<Opened | undefined> | undefined
}
let current: Ticket | undefined

function eligible(state: AppState, { targetId, agent, id }: Thread) {
  const network = typeof navigator === 'undefined' ? undefined : navigator as Navigator & { connection?: { saveData?: boolean } }
  // pi 的历史读取必须启动 RPC 进程。提前加载绝不启动或恢复 Agent。
  if (agent === 'pi' || !state.activeId || !state.eventsConnected || state.targetStates[targetId]?.state !== 'ready' ||
    !state.agentSettings?.historyPreload || !state.agentSettings.fastHistoryRead || !mobileChatEnabled(state.agentSettings, targetId, agent) ||
    network?.onLine === false || network?.connection?.saveData || state.needsRepair[state.activeId]) return
  const session = state.sessions[sessionKey(targetId, agent)]
  if (!session?.opened || session.opening || session.linkInterrupted || session.loadedThreads.has(id) || session.queueHistoryPending.has(id)) return
  const conn = state.connections.find((item) => item.id === state.activeId)
  if (conn) return { conn, session }
}

/** 一次触摸最多占用一份只读历史。直到真正打开前都不合并消息，不写入本地会话。 */
export function prepareHistory(get: () => AppState, thread: Thread) {
  current?.cancel()
  const initial = eligible(get(), thread)
  if (!initial) return
  const { conn, session } = initial
  const { targetId, agent, id: threadId } = thread
  const valid = (state: AppState) => {
    const now = eligible(state, thread)
    return now?.conn.id === conn.id && now.conn.fp === conn.fp && now.session.transport === session.transport &&
      now.session.restartEpoch === session.restartEpoch && now.session.state.threads[threadId] === session.state.threads[threadId]
  }
  let promise: Promise<Opened | undefined> | undefined
  let finished = false
  const preloadId = makeId()
  const start = setTimeout(() => {
    if (!valid(get())) return
    promise = getGateway().rpc<Opened>(conn, 'mobile.history.read', { targetId, agent, threadId, preloadId })
      .then((page) => page?.thread?.id === threadId && page.resumed === false ? page : undefined, () => undefined)
      .finally(() => { finished = true })
  }, 40)
  const expire = setTimeout(() => ticket.cancel(), 2000)
  const release = () => {
    current = undefined
    clearTimeout(start)
    clearTimeout(expire)
    document.removeEventListener('scroll', cancel, true)
  }
  const cancel = () => {
    if (current !== ticket) return
    release()
    if (promise && !finished) void getGateway().rpc(conn, 'mobile.history.cancel', { preloadId }).catch(() => {})
  }
  const ticket: Ticket = {
    cancel,
    take(state, wanted) {
      if (wanted.id !== threadId || wanted.targetId !== targetId || wanted.agent !== agent || !valid(state)) {
        cancel()
        return
      }
      release()
      return promise
    },
  }
  current = ticket
  document.addEventListener('scroll', cancel, true)
  return cancel
}

export function takeHistory(state: AppState, targetId: string, agent: AgentKind, id: string) {
  return current?.take(state, { targetId, agent, id })
}
