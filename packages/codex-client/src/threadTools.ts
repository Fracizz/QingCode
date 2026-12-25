import type { AgentKind } from '../../protocol/src/messages'
import type { ThreadTools } from '../../protocol/src/threadTools'
import { t } from '../../protocol/src/i18n'

export type * from '../../protocol/src/threadTools'

export const toolsKey = (desktop: string | null, target: string) => JSON.stringify([desktop, target])
type Snapshot = Record<string, ThreadTools | undefined>
let snapshot: Snapshot = {}
const listeners = new Set<() => void>()
export const threadTools = {
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
  get: () => snapshot,
  update(key: string, raw: unknown) {
    const value = raw as ThreadTools | undefined
    const old = snapshot[key]
    if (value && (!Array.isArray(value.later) || typeof value.instance !== 'string' ||
      (old?.instance === value.instance && old.revision >= value.revision))) return
    if (!value && !old) return
    snapshot = { ...snapshot, [key]: value }
    for (const listener of listeners) listener()
  },
}

export function laterAt(tools: ThreadTools | undefined, thread: { agent: AgentKind; id: string }) {
  return tools?.later.find((entry) => entry.agent === thread.agent && entry.threadId === thread.id)?.at
}

export function laterOptions(now = Date.now()) {
  const tonight = new Date(now)
  tonight.setHours(20, 0, 0, 0)
  const tomorrow = new Date(now)
  tomorrow.setDate(tomorrow.getDate() + 1)
  tomorrow.setHours(9, 0, 0, 0)
  return [
    { label: t('1 小时后'), at: now + 3600000 },
    { label: t('今晚 20:00'), at: tonight.getTime() },
    { label: t('明天上午 9:00'), at: tomorrow.getTime() },
  ].filter((option) => option.at > now)
}

export function localLaterTime(value: string, now = Date.now()): number | undefined {
  const match = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)$/.exec(value.trim())
  if (!match) return
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [number, number, number, number, number]
  const date = new Date(year, month - 1, day, hour, minute)
  if (date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day &&
    date.getHours() === hour && date.getMinutes() === minute && date.getTime() > now) return date.getTime()
}

export function searchAddress(desktop: string | null, target: string | null, agent: string | undefined, thread: string | null) {
  return JSON.stringify([desktop, target, agent, thread])
}

type Jump = { key: string; hit: import('../../protocol/src/threadTools').ContentHit }
let pending: Jump | undefined
let timeout: ReturnType<typeof setTimeout> | undefined
const jumpListeners = new Set<() => void>()
export const searchJump = {
  subscribe(listener: () => void) {
    jumpListeners.add(listener)
    return () => { jumpListeners.delete(listener) }
  },
  get: () => pending,
  set(value?: Jump) {
    pending = value
    clearTimeout(timeout)
    if (value) timeout = setTimeout(() => searchJump.set(), 30000)
    for (const listener of jumpListeners) listener()
  },
}
