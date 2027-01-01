import type { Gateway } from './client'
import { SANDBOX_SCHEME } from '@qn/codex-client'
import type { Connection } from './types'

// 只在本次应用进程内复用，避免把用户的会话图片写进浏览器持久存储。
const MAX_CHARS = 12 * 1024 * 1024
const MAX_ENTRIES = 96
const TTL = 5 * 60_000
const cache = new Map<string, { src: string; expires: number }>()
const pending = new Map<string, Promise<string | null>>()
let chars = 0

function remove(key: string) {
  chars -= cache.get(key)?.src.length ?? 0
  cache.delete(key)
}

function remember(key: string, src: string) {
  remove(key)
  cache.set(key, { src, expires: Date.now() + TTL })
  chars += src.length
  while (chars > MAX_CHARS || cache.size > MAX_ENTRIES) remove(cache.keys().next().value!)
}

export function clearSandboxImages(): void {
  cache.clear()
  pending.clear()
  chars = 0
}

/** url 是沙箱地址，或 Agent 查看过的图片在目标机上的绝对路径。 */
export function sandboxImageLoader(gateway: Pick<Gateway, 'rpc'>, conn: Connection, targetId: string) {
  return (url: string, thumbnail = false): Promise<string | null> => {
    const original = JSON.stringify([conn.id, conn.fp, targetId, url])
    const key = thumbnail ? 'thumb:' + original : original
    for (const candidate of thumbnail ? [original, key] : [key]) {
      const hit = cache.get(candidate)
      if (hit && hit.expires > Date.now()) {
        cache.delete(candidate)
        cache.set(candidate, hit)
        return Promise.resolve(hit.src)
      }
      if (hit) remove(candidate)
      const loading = pending.get(candidate)
      if (loading) return loading
    }
    const request = gateway.rpc<string | { thumbnail: string | null }>(conn, 'mobile.image.preview', {
      targetId, ...(SANDBOX_SCHEME.test(url) ? { url } : { path: url }), ...(thumbnail ? { thumbnail: true } : {}),
    }).then((result) => {
      // 旧网关忽略 thumbnail，直接返回原图，点开时不必再取一次。
      const src = typeof result === 'string' ? result : result?.thumbnail
      if (!src || !/^data:image\/(?:jpeg|png|gif|webp);base64,/i.test(src)) return null
      if (pending.get(key) === request) remember(typeof result === 'string' ? original : key, src)
      return src
    }).finally(() => {
      if (pending.get(key) === request) pending.delete(key)
    })
    pending.set(key, request)
    return request
  }
}
