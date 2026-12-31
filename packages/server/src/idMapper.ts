import type { JsonRpcId } from '@qn/protocol'

interface ForwardOptions {
  translation?: import('./translation/history').TranslationCall
  claimsThread?: boolean
  threadList?: boolean
  submissionKey?: string
  historyThreadId?: string
  historyPreview?: boolean
  remoteMethod?: string
  /** 首次请求只记下要读的页。接续请求保留原回包，随请求一起在断线或退出时释放。 */
  firstPage?: { threadId: string; limit: number; bytes?: number }
  /** 整轮历史页的字节上限和原请求；超出时按能放下的轮数重读一次。 */
  historyPage?: { bytes: number; request: Record<string, unknown> & { params: Record<string, unknown> } }
  metadata?: Record<string, unknown> & { result: Record<string, unknown> }
}

export interface ForwardedRequest extends ForwardOptions {
  clientId: number
  originalId: JsonRpcId
  daemonId: string
}

/**
 * 客户端请求 id 换成 daemon 侧 id 再转发，响应按原 id 回给发起者。
 * daemon 侧 id 用带前缀的字符串，避免和 codex 自己的数字 id 撞车。
 */
export class IdMapper {
  private next = 0
  private readonly byDaemonId = new Map<string, ForwardedRequest>()

  get size(): number {
    return this.byDaemonId.size
  }

  allocate(clientId: number, originalId: JsonRpcId, options: ForwardOptions = {}): string {
    const daemonId = `qn-c${++this.next}`
    this.byDaemonId.set(daemonId, { clientId, originalId, daemonId, ...options })
    return daemonId
  }

  has(daemonId: string) { return this.byDaemonId.has(daemonId) }

  take(daemonId: unknown): ForwardedRequest | undefined {
    if (typeof daemonId !== 'string') return undefined
    const entry = this.byDaemonId.get(daemonId)
    if (entry) this.byDaemonId.delete(daemonId)
    return entry
  }

  dropClient(clientId: number): ForwardedRequest[] {
    const dropped: ForwardedRequest[] = []
    for (const [daemonId, entry] of this.byDaemonId) {
      if (entry.clientId !== clientId) continue
      dropped.push(entry)
      this.byDaemonId.delete(daemonId)
    }
    return dropped
  }

  clear(): ForwardedRequest[] {
    const dropped = [...this.byDaemonId.values()]
    this.byDaemonId.clear()
    return dropped
  }
}
