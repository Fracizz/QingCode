import { parseSavedChats, type SavedChat } from './state'
import type { AppState } from './store'
import type { Connection } from './types'

const PREFIX = 'qn-mobile-browser:history:'
const GENERATION = PREFIX + 'generation'
const RESUME = 'qn-mobile-browser:resume'
const encoder = new TextEncoder()

function base64(bytes: Uint8Array): string {
  let text = ''
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(text)
}

function decode(value: string) {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0))
}

// Persist only encrypted snapshots in the tab. A fresh authenticated session supplies the key.
export class BrowserHistory {
  private key?: CryptoKey
  private readonly memory = new Map<string, string>()

  async unlock(raw?: string) {
    if (raw && globalThis.crypto?.subtle) {
      try {
        const bytes = decode(raw)
        const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
        const generation = base64(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
        this.memory.clear()
        try {
          if (sessionStorage.getItem(GENERATION) !== generation) this.clearRecords()
          sessionStorage.setItem(GENERATION, generation)
        } catch { /* Storage disabled. */ }
        this.key = key
        return
      } catch { /* Older gateways and browsers can still use in-memory history. */ }
    }
    this.key = undefined
    this.clearRecords()
  }

  clear() {
    this.key = undefined
    this.clearRecords()
    try {
      sessionStorage.removeItem(RESUME)
      sessionStorage.removeItem(GENERATION)
    } catch { /* Storage disabled. */ }
  }

  clearRecords() {
    this.memory.clear()
    try {
      for (const name of Object.keys(sessionStorage)) if (name !== GENERATION && name.startsWith(PREFIX)) sessionStorage.removeItem(name)
    } catch { /* Storage may be unavailable in private mode. */ }
  }

  async read(name: string): Promise<string | null> {
    const cached = this.memory.get(name)
    if (cached !== undefined || !this.key) return cached ?? null
    try {
      const raw = sessionStorage.getItem(PREFIX + name)
      if (!raw) return null
      const data = decode(raw)
      const key = this.key
      const clear = await crypto.subtle.decrypt({
        name: 'AES-GCM', iv: data.subarray(0, 12), additionalData: encoder.encode(name),
      }, key, data.subarray(12))
      return key === this.key ? new TextDecoder().decode(clear) : null
    } catch { return null }
  }

  async write(name: string, value: string | null, evict: readonly string[] = []) {
    if (value === null) this.memory.delete(name)
    else this.memory.set(name, value)
    const key = this.key
    if (!key) return
    try {
      if (value === null) return sessionStorage.removeItem(PREFIX + name)
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(name) },
        key, encoder.encode(value))
      if (this.key !== key) return
      const record = base64(iv) + base64(new Uint8Array(bytes))
      // On quota exhaustion, reclaim the least recently read history pages first.
      for (let i = 0; ; i++) {
        try {
          sessionStorage.setItem(PREFIX + name, record)
          return
        } catch (error) {
          const older = evict[i]
          if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError' || !older) throw error
          sessionStorage.removeItem(PREFIX + older)
        }
      }
    } catch {
      // A full tab must not leave a previous version of the same record visible on reload.
      try { sessionStorage.removeItem(PREFIX + name) } catch { /* Memory only. */ }
    }
  }
}

// Record navigation per tab so reloading one chat does not open a different tab's conversation.
export function rememberBrowserPage(state: AppState) {
  try {
    const { activeId, connections, page, selectedTargetId, selectedAgent, selectedProjectId, selectedThreadId } = state
    const conn = connections.find((item) => item.id === activeId)
    sessionStorage.removeItem(RESUME)
    if (!conn || state.needsRepair[conn.id] || (page !== 'chat' && page !== 'workspace')) return
    const chat = page === 'chat' && selectedTargetId && selectedThreadId
      ? { targetId: selectedTargetId, projectId: selectedProjectId, threadId: selectedThreadId, agent: selectedAgent } : undefined
    sessionStorage.setItem(RESUME, JSON.stringify({ id: conn.id, fp: conn.fp, chat }))
  } catch { /* A fresh connections page is always available. */ }
}

export function browserReload(conn: Connection): { chat?: SavedChat } | null {
  try {
    const raw = sessionStorage.getItem(RESUME)
    sessionStorage.removeItem(RESUME)
    if (!raw || (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type !== 'reload') return null
    const record = JSON.parse(raw)
    if (record?.id !== conn.id || record.fp !== conn.fp) return null
    const chat = parseSavedChats(raw).chat
    return chat ? { chat } : {}
  } catch { return null }
}
