import { isAgentKind } from '@qn/protocol'
import type { AgentKind } from '../../../shared/backendApi'
import type { Annotation } from './annotations'
import { removePlaceholder, type Attachment, type SkillRef } from './attachments'

/** Unsent main chat input, keyed by composer draft key. */
export type ChatDraft = {
  text: string
  annotations: Annotation[]
  attachments: Attachment[]
  skills: Partial<Record<AgentKind, SkillRef[]>>
}

type StoredDraft = {
  at: number
  text: string
  annotations: { quote: string; comment: string }[]
  /** Files already on the target. Image data and unfinished uploads are left out to stay within the storage quota. */
  files: { name: string; path: string; size?: number }[]
  skills: ChatDraft['skills']
  /** The agent picked for a new chat, which its key does not carry. */
  agent?: AgentKind
  /** Attachments that could not be kept. */
  dropped?: number
}

export type RestoredDrafts = { drafts: Record<string, ChatDraft>; agents: Record<string, AgentKind>; dropped: number }

const STORAGE_KEY = 'qn-chat-drafts'
const MAX_DRAFTS = 50
const MAX_AGE_MS = 30 * 24 * 60 * 60_000
const SAVE_DELAY_MS = 300

/** Drafts are immutable, so the first time an object is seen is when it was last edited. */
const editedAt = new WeakMap<ChatDraft, number>()
let pending: { timer: ReturnType<typeof setTimeout>; save: () => void } | undefined

/** Browsers may be shared and can open several tabs, so only the desktop app keeps drafts on disk. */
export const keepsChatDrafts = (): boolean => !!window.qn && !window.qn.web

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const rows = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.filter(isRecord) : []

function toStored(draft: ChatDraft, agent: AgentKind | undefined, now: number): StoredDraft | null {
  let at = editedAt.get(draft)
  if (at === undefined) editedAt.set(draft, at = now)
  let text = draft.text
  let dropped = 0
  const files: StoredDraft['files'] = []
  for (const item of draft.attachments) {
    if (item.kind === 'file' && item.status === 'ready' && item.targetPath) {
      files.push({ name: item.name, path: item.targetPath, size: item.size })
      continue
    }
    text = removePlaceholder(text, item.name)
    dropped++
  }
  const skills = Object.fromEntries(Object.entries(draft.skills).filter(([, list]) => list?.length))
  if (!text && !files.length && !draft.annotations.length && !Object.keys(skills).length && !dropped) return null
  return {
    at, text, files, skills,
    annotations: draft.annotations.map(({ quote, comment }) => ({ quote, comment })),
    ...(agent ? { agent } : {}), ...(dropped ? { dropped } : {}),
  }
}

function writeDrafts(drafts: Readonly<Record<string, ChatDraft>>, agents: Readonly<Record<string, AgentKind>>): void {
  const now = Date.now()
  let entries = Object.entries(drafts)
    .flatMap(([key, draft]): [string, StoredDraft][] => {
      const stored = toStored(draft, agents[key], now)
      return stored ? [[key, stored]] : []
    })
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, MAX_DRAFTS)
  for (;;) {
    try {
      if (entries.length) localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)))
      else localStorage.removeItem(STORAGE_KEY)
      return
    } catch {
      if (!entries.length) return
      // Over quota: give up the longest draft rather than leaving outdated copies of all of them.
      const longest = entries.reduce((a, b) => JSON.stringify(b[1]).length > JSON.stringify(a[1]).length ? b : a)
      entries = entries.filter((entry) => entry !== longest)
    }
  }
}

/** Typing saves once it pauses. Call {@link flushChatDrafts} before the window goes away. */
export function saveChatDrafts(drafts: Readonly<Record<string, ChatDraft>>, agents: Readonly<Record<string, AgentKind>>): void {
  if (!keepsChatDrafts()) return
  clearTimeout(pending?.timer)
  pending = { timer: setTimeout(flushChatDrafts, SAVE_DELAY_MS), save: () => writeDrafts(drafts, agents) }
}

export function flushChatDrafts(): void {
  if (!pending) return
  const { timer, save } = pending
  clearTimeout(timer)
  pending = undefined
  save()
}

function parseDraft(value: unknown, now: number): { draft: ChatDraft; agent?: AgentKind; dropped: number } | null {
  if (!isRecord(value) || typeof value.text !== 'string' || typeof value.at !== 'number' || !(now - value.at < MAX_AGE_MS)) return null
  const skills: ChatDraft['skills'] = {}
  for (const [agent, list] of Object.entries(isRecord(value.skills) ? value.skills : {})) {
    const known = rows(list).flatMap(({ name, path }) => typeof name === 'string' && typeof path === 'string' ? [{ name, path }] : [])
    if (isAgentKind(agent) && known.length) skills[agent] = known
  }
  const draft: ChatDraft = {
    text: value.text,
    annotations: rows(value.annotations).flatMap(({ quote, comment }) => typeof quote === 'string' && typeof comment === 'string'
      ? [{ id: crypto.randomUUID(), quote, comment }] : []),
    attachments: rows(value.files).flatMap(({ name, path, size }): Attachment[] => typeof name === 'string' && typeof path === 'string' && path
      ? [{ id: crypto.randomUUID(), kind: 'file', name, ...(typeof size === 'number' ? { size } : {}), localPath: '', targetPath: path, status: 'ready' }] : []),
    skills,
  }
  editedAt.set(draft, value.at)
  return { draft, ...(isAgentKind(value.agent) ? { agent: value.agent } : {}), dropped: typeof value.dropped === 'number' ? value.dropped : 0 }
}

export function loadChatDrafts(): RestoredDrafts {
  const restored: RestoredDrafts = { drafts: {}, agents: {}, dropped: 0 }
  if (!keepsChatDrafts()) return restored
  flushChatDrafts()
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')
    const now = Date.now()
    for (const [key, value] of Object.entries(isRecord(saved) ? saved : {})) {
      const parsed = parseDraft(value, now)
      if (!parsed) continue
      const { draft, agent, dropped } = parsed
      restored.dropped += dropped
      if (agent) restored.agents[key] = agent
      if (draft.text || draft.annotations.length || draft.attachments.length || Object.keys(draft.skills).length) restored.drafts[key] = draft
    }
  } catch {
    // Damaged data or disabled storage: start with empty composers.
  }
  return restored
}
