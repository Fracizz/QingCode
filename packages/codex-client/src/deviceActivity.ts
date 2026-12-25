import type { ServerParams, ServerResult } from '../../protocol/src/messages'

export type DeviceFlow = 'send' | 'reply' | 'idle'
type StatusReader = (params: ServerParams<'codex.status'>) => Promise<unknown>
type Visibility = {
  readonly hidden: boolean
  addEventListener(type: 'visibilitychange', handler: () => void): void
  removeEventListener(type: 'visibilitychange', handler: () => void): void
}

const recentSends = new Map<string, ReturnType<typeof setTimeout>>()
const listeners = new Set<(id: string) => void>()

/** 只记录本客户端实际发出的对话请求。保留一小段时间，切回连接页也能看见。 */
export function noteDeviceSend(method: string, params: unknown, connectionId?: string): void {
  if (!params || typeof params !== 'object') return
  const request = params as { targetId?: string; msg?: { method?: string }; method?: string; params?: { action?: string }; action?: string }
  const id = connectionId ?? request.targetId
  if (!id) return
  const action = method === 'mobile.term.chatInput' ? request.action
    : method === 'server.req' && request.method === 'term.chatInput' ? request.params?.action : undefined
  const turn = method === 'mobile.turn.start' || (method === 'codex.send' &&
    (request.msg?.method === 'turn/start' || request.msg?.method === 'turn/steer'))
  if (!turn && action !== 'submit' && action !== 'steer' && action !== 'respond') return
  clearTimeout(recentSends.get(id))
  recentSends.set(id, setTimeout(() => {
    recentSends.delete(id)
    for (const listener of listeners) listener(id)
  }, 2500))
  for (const listener of listeners) listener(id)
}

async function readChatActivity(read: StatusReader, visible: () => boolean): Promise<boolean> {
  type Status = ServerResult<'codex.status'>
  const status = await read({ agent: 'codex', chatActivity: 'all' }) as Status
  if (typeof status?.chatActive === 'boolean') return status.chatActive
  // 旧 daemon 只提供单个 Agent 的轮次数。进程常驻时 running 也为真，不能用来判断对话。
  if (!visible() || typeof status?.activeTurns !== 'number') return false
  if (status.activeTurns > 0) return true
  const others = await Promise.allSettled([read({ agent: 'claude' }), read({ agent: 'pi' })])
  return others.some((result) => result.status === 'fulfilled' && (result.value as Status)?.activeTurns > 0)
}

/** 仅在关系图可见时读取，按设备独立调度，慢线路不阻塞其他设备。 */
export function watchDeviceActivity(id: string, read: StatusReader, visibility: Visibility, update: (flow: DeviceFlow) => void): () => void {
  let stopped = false
  let pending = false
  let active = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const visible = () => !stopped && !visibility.hidden
  const publish = () => update(recentSends.has(id) ? 'send' : active ? 'reply' : 'idle')
  const poll = async () => {
    if (pending || !visible()) return
    pending = true
    const result = await readChatActivity(read, visible).catch(() => false)
    pending = false
    if (!visible()) return
    active = result
    publish()
    timer = setTimeout(poll, active ? 2000 : 4000)
  }
  const refresh = () => {
    clearTimeout(timer)
    if (visibility.hidden) active = false
    else {
      publish()
      void poll()
    }
  }
  const sent = (key: string) => {
    if (id === key) refresh()
  }
  listeners.add(sent)
  visibility.addEventListener('visibilitychange', refresh)
  refresh()
  return () => {
    stopped = true
    clearTimeout(timer)
    listeners.delete(sent)
    visibility.removeEventListener('visibilitychange', refresh)
  }
}
