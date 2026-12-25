import { parseMobileLinkDrop, type MobileLinkDrop } from '@qn/codex-client'
import type { Gateway } from './client'
import type { LinkEvent } from './transport'
import type { Connection } from './types'

const STORAGE = 'qn-mobile-link-journal-v1'
const LIMIT = 500
const PHASES = ['connecting', 'connected', 'reconnecting', 'disconnected', 'reconnected', 'failed']
let entries: LinkEvent[] = []
let storage: Pick<Gateway, 'storageGet' | 'storageSet'> | undefined
let pending = Promise.resolve()
let cleared = false
const listeners = new Set<() => void>()
const drops = new Map<string, MobileLinkDrop>()

export function parseLinkJournal(raw: string | null): LinkEvent[] {
  if (!raw) return []
  try {
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value)) return []
    return value.slice(-LIMIT).flatMap((entry): LinkEvent[] => {
      const clean = parseMobileLinkDrop({ ...entry, reason: entry?.reason ?? 'interrupted' })
      if (!clean || !PHASES.includes(entry?.phase)) return []
      const { reason, ...fields } = clean
      const phase: LinkEvent['phase'] = entry.phase
      return [{ ...fields, phase, ...(phase === 'disconnected' || phase === 'failed' ? { reason } : {}) }]
    })
  } catch {
    return []
  }
}

export function startLinkJournal(gateway: Pick<Gateway, 'storageGet' | 'storageSet'>): void {
  if (storage) return
  storage = gateway
  pending = gateway.storageGet(STORAGE).then((raw) => {
    if (cleared) return
    entries = [...parseLinkJournal(raw), ...entries].slice(-LIMIT)
    for (const listener of listeners) listener()
  }).catch(() => undefined)
}

function publish(next: LinkEvent[]): void {
  entries = next.slice(-LIMIT)
  for (const listener of listeners) listener()
  pending = pending.then(() => storage?.storageSet(STORAGE, entries.length ? JSON.stringify(entries) : null)).catch(() => undefined)
}

export const linkJournalEntries = () => entries
export function subscribeLinkJournal(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function clearLinkJournal(): void {
  cleared = true
  drops.clear()
  publish([])
}

export function noteLink(gateway: Pick<Gateway, 'rpc'>, conn: Connection, entry: LinkEvent): void {
  publish([...entries, entry])
  if (entry.phase === 'disconnected') {
    const drop = parseMobileLinkDrop(entry)
    if (drop) drops.set(conn.id, drop)
  } else if (entry.phase === 'connected' || entry.phase === 'reconnected') {
    const drop = drops.get(conn.id)
    drops.delete(conn.id)
    if (drop) void gateway.rpc(conn, 'mobile.linkDrop', drop).catch(() => undefined)
  }
}
