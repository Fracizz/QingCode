import { randomUUID } from 'node:crypto'
import type { PreviewInput } from '@qn/protocol'
import type { ParentPortLike } from '../secretStore'
import { isRecord } from './gatewayPolicy'

export type ViewCommand = { action: 'open'; url: string; scope: string } | { action: 'close' } |
  { action: 'frame'; input?: PreviewInput }

const pending = new Map<string, (value?: string) => void>()
let attached = false

/** 只有桌面网关提供网页版，独立节点不会加载 Electron。 */
export function previewView(id: string, command: ViewCommand): Promise<{ image: string }> {
  const port = process.parentPort as unknown as ParentPortLike | undefined
  if (!port) return Promise.reject(new Error('Preview unavailable'))
  if (!attached) {
    attached = true
    port.on('message', ({ data }) => {
      if (isRecord(data) && data.type === 'preview.result' && typeof data.key === 'string') {
        pending.get(data.key)?.(typeof data.image === 'string' ? data.image : undefined)
      }
    })
  }
  return new Promise((resolve, reject) => {
    const key = randomUUID()
    const timer = setTimeout(() => pending.get(key)?.(), 20_000)
    pending.set(key, (image) => {
      clearTimeout(timer)
      pending.delete(key)
      if (image === undefined) reject(new Error('Preview unavailable'))
      else resolve({ image })
    })
    port.postMessage({ type: 'preview.view', key, id, command })
  })
}
