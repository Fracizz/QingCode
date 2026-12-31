import type { AgentKind } from './messages'

export const REPLY_TRANSLATION_METHOD = 'qingcode/replyTranslation'
export const OUTGOING_TRANSLATION_METHOD = 'qingcode/outgoingTranslation'
export const QUESTION_TRANSLATION_METHOD = 'qingcode/questionTranslation'

export type OutgoingMessageTranslation = { text: string; language: string; model: string }

export type QuestionTranslation = [original: string, translated: string][]

export function parseQuestionTranslation(value: unknown): QuestionTranslation | undefined {
  if (!Array.isArray(value)) return
  const pairs: QuestionTranslation = []
  for (const pair of value) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string' || !pair[1].trim()) continue
    pairs.push([pair[0], pair[1]])
  }
  if (pairs.length) return pairs
}

export const OUTGOING_TRANSLATION_TIMEOUT_MS = 12_000
const MAX_OUTGOING_TRANSLATION_TIMEOUT_MS = 24_000

/** Long prompts take longer to generate. The cap leaves time to start the turn within the 30-second relay timeout. */
export function outgoingTranslationTimeout(text: string): number {
  return Math.min(MAX_OUTGOING_TRANSLATION_TIMEOUT_MS, OUTGOING_TRANSLATION_TIMEOUT_MS + Math.max(0, text.length - 500) * 4)
}

export const DEFAULT_REPLY_LANGUAGE = 'Simplified Chinese'
export const AUTO_TRANSLATION_LANGUAGE = 'auto-zh-en'

export type TranslationConfig = {
  enabledAgents?: AgentKind[]
  keepTitleLanguage?: boolean
  translateReplies: boolean
  replyMode?: 'manual' | 'auto'
  /** Target language of agent replies and questions. */
  replyLanguage?: string
  baseUrl: string
  model: string
  language: string
  enabled: boolean
}

export function translationEnabledFor(config: TranslationConfig | undefined, agent: string): boolean {
  return config?.enabled === true && (config.enabledAgents?.some(kind => kind === agent) ?? true)
}

export type TranslationScope = { agent: AgentKind; threadId?: string }
export type TranslationBilling = {
  chargedUsd: number
  goAllowanceUsd: number
  unreportedRequests: number
}

export type TranslationSettings = TranslationConfig & {
  configured: boolean
  /** The saved profile cannot be read. Sends stay blocked until it is configured again or cleared. */
  broken?: boolean
  skipNext: boolean
  hasKey: boolean
  canConfigure: boolean
  supportsAutomaticLanguage?: boolean
  override: boolean | null
  active: boolean
  pending: boolean
  requests: number
  tokens: number
  billing?: TranslationBilling
}

export type TranslationUpdate = TranslationConfig & { apiKey?: string }
export type TranslationRequest = {
  'translation.reply': { params: TranslationScope & { threadId: string; turnId: string; itemId: string; text: string }; result: { accepted: boolean } }
  'translation.read': { params: TranslationScope; result: TranslationSettings }
  'translation.configure': { params: TranslationScope & TranslationUpdate; result: TranslationSettings }
  'translation.models': { params: TranslationUpdate; result: string[] }
  'translation.test': { params: TranslationUpdate; result: string }
  'translation.toggle': { params: TranslationScope & { enabled: boolean | null }; result: TranslationSettings }
  'translation.skip': { params: TranslationScope & { skip: boolean }; result: TranslationSettings }
  'translation.clear': { params: TranslationScope; result: TranslationSettings }
  'translation.cancel': { params: TranslationScope; result: TranslationSettings }
}
export type TranslationMethod = keyof TranslationRequest

export const OPENCODE_BASE = 'https://opencode.ai/inference/openai/v1'
export const OPENCODE_GO_BASE = 'https://opencode.ai/inference/go/openai/v1'

export function isOpenCodeTranslation(baseUrl: string): boolean {
  return baseUrl === OPENCODE_BASE || baseUrl === OPENCODE_GO_BASE
}
