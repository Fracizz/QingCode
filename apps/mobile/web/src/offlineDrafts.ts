import { parseModelPrefs, sanitizeAgentPresets, type AccessSelection, type AgentPreset, type SessionAccessSelection, type TurnOverrides } from '@qn/codex-client'
import { isAgentKind } from './agents'
import { isRecord, parseProjects, parseStoredRecord } from './state'
import type { ModelPrefs } from './models'
import type { MobileTurnAccess, QueuedSend } from './queuedSends'
import type { AgentKind, Connection, Project } from './types'
import { isDraftImage, type DraftImage } from './composerLogic'

export const OFFLINE_DRAFTS_KEY = 'offlineDrafts'
export const OFFLINE_DRAFT_SELECTION_KEY = 'offlineDraftSelection'

type DraftMessage = Pick<QueuedSend, 'text' | 'annotations' | 'attachments' | 'delegate'>
type Dispatch = 'tracked' | 'legacy'

export type PendingDraftSend = DraftMessage & {
  createId: string
  sendId: string
  /** 点发送的时间，用于列表排序；旧数据没有此字段。 */
  sentAt?: number
  pairingId?: string
  prefs: ModelPrefs
  images?: readonly DraftImage[]
  skipTranslation?: true
  createAttempt?: Dispatch
  threadId?: string
  sendAttempt?: { via: Dispatch; overrides: TurnOverrides; access: MobileTurnAccess }
  error?: string
}

export type LocalConversationDraft = {
  id: string
  desktopId: string
  fp: string
  project: Project
  agent: AgentKind
  preset?: AgentPreset
  prefs?: ModelPrefs
  access?: SessionAccessSelection
  /** access 为 plan 时，退出或计划获批后恢复的选择。 */
  planReturn?: AccessSelection
  /** Deliver the first message untranslated. */
  skipTranslation?: true
  pending?: PendingDraftSend
}

export function restoreLocalDrafts(raw: string | null, connections: readonly Connection[]): Record<string, LocalConversationDraft> {
  const drafts: Record<string, LocalConversationDraft> = Object.create(null)
  for (const [id, entry] of Object.entries(parseStoredRecord(raw))) {
    if (!isRecord(entry) || entry.id !== id || typeof entry.desktopId !== 'string' || typeof entry.fp !== 'string' ||
      !isAgentKind(entry.agent) || !connections.some((conn) => conn.id === entry.desktopId && conn.fp === entry.fp)) continue
    const project = parseProjects([entry.project])[0]
    if (!project?.path) continue
    const preset = sanitizeAgentPresets({ [project.targetId]: [entry.preset] })?.[project.targetId]?.[0]
    const pending = entry.pending
    if (pending !== undefined && (!isRecord(pending) || typeof pending.createId !== 'string' || typeof pending.sendId !== 'string' ||
      typeof pending.text !== 'string' || !Array.isArray(pending.annotations) || !Array.isArray(pending.attachments) ||
      !isRecord(pending.prefs) || typeof pending.delegate !== 'boolean' ||
      (pending.sentAt !== undefined && typeof pending.sentAt !== 'number') || (pending.threadId !== undefined && typeof pending.threadId !== 'string'))) continue
    const { access, planReturn } = entry
    drafts[id] = { id, desktopId: entry.desktopId, fp: entry.fp, project, agent: entry.agent, preset,
      ...(isRecord(entry.prefs) ? { prefs: parseModelPrefs(JSON.stringify({ [entry.agent]: entry.prefs }))[entry.agent] } : {}),
      ...(access === 'inherit' || access === 'default' || access === 'auto' || access === 'fullAccess' || access === 'plan'
        ? { access } : {}),
      ...(access === 'plan' && (planReturn === 'inherit' || planReturn === 'default' || planReturn === 'auto' || planReturn === 'fullAccess')
        ? { planReturn } : {}),
      ...(entry.skipTranslation === true ? { skipTranslation: true as const } : {}),
      ...(pending ? { pending: { ...pending, images: Array.isArray(pending.images) ? pending.images.filter(isDraftImage) : undefined } as PendingDraftSend } : {}) }
  }
  return drafts
}
