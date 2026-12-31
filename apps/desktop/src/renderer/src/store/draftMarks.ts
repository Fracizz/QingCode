import type { AgentKind } from '../../../shared/backendApi'
import { findTerminalDraft, hasTerminalDraft, loadTerminalDraft, subscribeTerminalDrafts } from '@qn/codex-client'
import { useSyncExternalStore } from 'react'
import { create } from 'zustand'
import { useTerminalSideChats } from '../features/terminal/terminalSideChats'
import { useCodex } from './codex'
import { composerDraftKey, isBlankDraft, type ChatAddress } from './codexState'

/**
 * Which main chat composers hold unsent content. The drafts themselves live in the chat panel,
 * so the sidebar subscribes to their keys only and does not redraw while the user types.
 */
export const useMainDrafts = create<{ keys: ReadonlySet<string>; newChatAgents: Readonly<Record<string, AgentKind>> }>(() => ({
  keys: new Set(), newChatAgents: {},
}))

type DraftContent = {
  text: string
  annotations?: readonly { quote: string; comment: string }[]
  attachments?: readonly { name: string }[]
  skills?: readonly { name: string }[]
}

/** Opening words of a draft. Without text, falls back to the first annotation, then to attachment and skill names. */
export function draftExcerpt({ text, annotations = [], attachments = [], skills = [] }: DraftContent): string {
  const note = annotations.find(({ comment, quote }) => comment.trim() || quote.trim())
  return (text.trim() || note?.comment.trim() || note?.quote.trim()
    || [...attachments, ...skills].map(({ name }) => name).join(', ')).slice(0, 300)
}

/** Read when a preview opens. Kept outside the store so typing does not notify the chat list. */
let mainExcerpts: Readonly<Record<string, string>> = {}

/** Takes the excerpt of every unsent main draft by its composer key. */
export function publishMainDrafts(excerpts: Readonly<Record<string, string>>): void {
  mainExcerpts = excerpts
  const keys = Object.keys(excerpts)
  const previous = useMainDrafts.getState().keys
  if (keys.length !== previous.size || keys.some((key) => !previous.has(key))) useMainDrafts.setState({ keys: new Set(keys) })
}

/** Remembers the agent picked for a new chat, so reopening the draft does not fall back to the default agent. */
export function rememberNewChatAgent(draftKey: string, agent: AgentKind): void {
  if (useMainDrafts.getState().newChatAgents[draftKey] === agent) return
  useMainDrafts.setState((state) => ({ newChatAgents: { ...state.newChatAgents, [draftKey]: agent } }))
}

const newChatKey = (targetId: string, cwd: string) => composerDraftKey({ currentThreadId: null, currentTargetId: targetId, currentCwd: cwd })

/** The unsent new chat of a project, or null when there is none or its composer is already on screen. */
export function useNewChatDraft(targetId: string, cwd: string, covered: boolean): { agent?: AgentKind } | null {
  const key = newChatKey(targetId, cwd)
  const unsent = useMainDrafts((state) => state.keys.has(key))
  const agent = useMainDrafts((state) => state.newChatAgents[key])
  const visible = useCodex((state) => !state.openingThread && composerDraftKey(state) === key) && !covered
  return unsent && !visible ? { agent } : null
}

function mainKeyMatches(key: string, { targetId, agent, threadId }: ChatAddress): boolean {
  // Keys are JSON of [target, directory, agent, thread]; new chats start with `draft:`.
  return key.startsWith(`[${JSON.stringify(targetId)},`) && key.endsWith(`,${JSON.stringify(agent)},${JSON.stringify(threadId)}]`)
}

/** Terminal chat drafts are stored under JSON of [target, terminal, session, start time]. */
const terminalPrefix = (...parts: string[]) => `[${parts.map((part) => JSON.stringify(part)).join(',')},`

/** Pass the session when known: a terminal that moved on to another session keeps the draft of the previous one. */
export function useTerminalUnsent(targetId: string, termId: string | undefined, sessionId?: string): boolean {
  const prefix = termId && (sessionId ? terminalPrefix(targetId, termId, sessionId) : terminalPrefix(targetId, termId))
  return useSyncExternalStore(subscribeTerminalDrafts, () => !!prefix && hasTerminalDraft((scope) => scope.startsWith(prefix)))
}

type DraftOwner = ChatAddress & { termId?: string }

const unsentSideChats = (sideChats: ReturnType<typeof useCodex.getState>['sideChats'], { targetId, agent, threadId }: ChatAddress) =>
  Object.values(sideChats).filter((chat) => chat.targetId === targetId && chat.agent === agent
    && chat.parentThreadId === threadId && !chat.expired && !isBlankDraft(chat))

const sideTerminalIds = (chats: ReturnType<typeof useTerminalSideChats.getState>['chats'], { targetId, agent, threadId }: ChatAddress) =>
  Object.values(chats).flatMap((chat) => agent === 'claude' && chat.targetId === targetId && chat.parent === threadId && chat.info ? [chat.info.termId] : [])

const findSideTerminalDraft = (targetId: string, termIds: readonly string[]) =>
  findTerminalDraft((scope) => termIds.some((id) => scope.startsWith(terminalPrefix(targetId, id))))

/** Unsent content in the chat itself, its terminal chat, or any of its side chats. */
export function useThreadUnsent({ termId, ...chat }: DraftOwner): boolean {
  const main = useMainDrafts((state) => [...state.keys].some((key) => mainKeyMatches(key, chat)))
  const side = useCodex((state) => unsentSideChats(state.sideChats, chat).length > 0)
  const terminal = useTerminalUnsent(chat.targetId, termId, chat.threadId)
  const sideTerminals = useTerminalSideChats((state) => sideTerminalIds(state.chats, chat).join('\n'))
  const terminalSide = useSyncExternalStore(subscribeTerminalDrafts, () => !!sideTerminals
    && findSideTerminalDraft(chat.targetId, sideTerminals.split('\n')) !== undefined)
  return main || side || terminal || terminalSide
}

/** Excerpt for the hover preview. Drafts typed in the chat itself come before those in its side chats. */
export function threadDraftExcerpt({ termId, ...chat }: DraftOwner): { text: string; side: boolean } {
  const stored = (scope: string) => {
    const draft = loadTerminalDraft(scope)
    return draft ? draftExcerpt({ ...draft, attachments: draft.files }) : ''
  }
  const mainKey = Object.keys(mainExcerpts).find((key) => mainKeyMatches(key, chat))
  if (mainKey) return { text: mainExcerpts[mainKey]!, side: false }
  const terminal = termId && findTerminalDraft((scope) => scope.startsWith(terminalPrefix(chat.targetId, termId, chat.threadId)))
  if (terminal) return { text: stored(terminal), side: false }
  const side = unsentSideChats(useCodex.getState().sideChats, chat)[0]
  if (side) return { text: draftExcerpt({ ...side, text: side.draft }), side: true }
  const sideTerminal = findSideTerminalDraft(chat.targetId, sideTerminalIds(useTerminalSideChats.getState().chats, chat))
  return { text: sideTerminal ? stored(sideTerminal) : '', side: !!sideTerminal }
}
