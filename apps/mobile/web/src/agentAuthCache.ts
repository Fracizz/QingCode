import { isAgentAuthStatus, type AgentAuthReadings } from '@qn/codex-client'
import { AGENTS } from './agents'
import { isRecord } from './state'
import type { AgentKind, Connection } from './types'

type Reading = NonNullable<AgentAuthReadings[AgentKind]>
type CacheEntry = { runtimeId?: string; reading: Reading }

function readEntry(value: unknown): Reading | undefined {
  if (!isRecord(value) || !isAgentAuthStatus(value.status)) return
  return { status: value.status, ...(typeof value.provider === 'string' ? { provider: value.provider } : {}) }
}

export function parseAgentReadings(value: unknown): AgentAuthReadings {
  const readings: AgentAuthReadings = {}
  if (isRecord(value)) for (const agent of AGENTS) {
    const row = readEntry(value[agent])
    if (row) readings[agent] = row
  }
  return readings
}

const storageKey = (id: string) => 'qn.agentAuth.' + id

function stored(conn: Connection): Record<string, CacheEntry> {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(storageKey(conn.id)) ?? 'null')
    if (isRecord(data) && data.fp === conn.fp && isRecord(data.entries)) return data.entries as Record<string, CacheEntry>
  } catch { /* 存储不可用时仍可在当前页面检测。 */ }
  return {}
}

export function clearAgentAuthCache(desktopId: string) {
  try { localStorage.removeItem(storageKey(desktopId)) } catch { /* 存储不可用。 */ }
}

export function targetAuthCache(conn: Connection, targetId: string, prefs: Partial<Record<AgentKind, { runtimeId?: string }>> | undefined) {
  return {
    read(): AgentAuthReadings {
      const entries = stored(conn)
      const readings: AgentAuthReadings = {}
      for (const agent of AGENTS) {
        const entry = entries[JSON.stringify([targetId, agent])]
        if (entry && entry.runtimeId === prefs?.[agent]?.runtimeId) {
          const row = readEntry(entry.reading)
          if (row) readings[agent] = row
        }
      }
      return readings
    },
    save(readings: AgentAuthReadings) {
      const entries = stored(conn)
      for (const agent of AGENTS) {
        const reading = readings[agent]
        if (reading && reading.status !== 'unknown') {
          entries[JSON.stringify([targetId, agent])] = { runtimeId: prefs?.[agent]?.runtimeId, reading }
        }
      }
      try { localStorage.setItem(storageKey(conn.id), JSON.stringify({ fp: conn.fp, entries })) } catch { /* 内存结果仍可用。 */ }
    },
  }
}
