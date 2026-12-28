export type PreviewEndpoint = { port: number; host?: 'localhost' | '127.0.0.1' | '::1' }

export function previewEndpoint(value: unknown): PreviewEndpoint | null {
  if (!value || typeof value !== 'object') return null
  const { host, port } = value as Record<string, unknown>
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 ||
    (host !== undefined && host !== 'localhost' && host !== '127.0.0.1' && host !== '::1')) return null
  return { host: host ?? 'localhost', port }
}

export const PREVIEW_CHUNK_LIMIT = 256 * 1024

/** 每条连接的通道独立编号。0 只用于读响应，写请求携带目标通道号。 */
export class PreviewChunk {
  constructor(readonly bytes: Uint8Array, readonly channel = 0) {}
}

export interface PreviewMethods {
  'preview.check': { params: void; result: { version: 1 } }
  'preview.open': { params: PreviewEndpoint; result: { channel: number } }
  'preview.read': { params: { channel: number }; result: PreviewChunk | null }
  'preview.write': { params: PreviewChunk; result: null }
  'preview.end': { params: { channel: number }; result: null }
  'preview.close': { params: { channel: number }; result: null }
}

export function previewAddress(input: unknown): URL | null {
  if (typeof input !== 'string' || input.length > 8192) return null
  const text = input.trim()
  try {
    const url = new URL(/^\d{1,5}$/.test(text) ? 'http://localhost:' + text : text)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port === '0') return null
    if (url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = 'localhost'
    return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? url : null
  } catch {
    return null
  }
}

export type PreviewInput = { kind: 'tap'; x: number; y: number } | { kind: 'scroll'; dy: number } |
  { kind: 'insert'; text: string } | { kind: 'enter' | 'backspace' | 'reload' | 'back' }

export type MobilePreviewRequest =
  | { action: 'open'; targetId: string; projectId: string; address: string }
  | { action: 'close' | 'keep'; id: string }
  | { action: 'frame'; id: string; input?: PreviewInput }
