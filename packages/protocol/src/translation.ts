import type { AgentKind } from './messages'

export type TranslationConfig = {
  baseUrl: string
  model: string
  language: string
  replyChinese: boolean
  enabled: boolean
}

export type TranslationScope = { agent: AgentKind; threadId?: string }
export type TranslationSettings = TranslationConfig & {
  configured: boolean
  skipNext: boolean
  hasKey: boolean
  canConfigure: boolean
  override: boolean | null
  active: boolean
  pending: boolean
  requests: number
  tokens: number
}

export type TranslationUpdate = TranslationConfig & { apiKey?: string }
export type TranslationRequest = {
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
