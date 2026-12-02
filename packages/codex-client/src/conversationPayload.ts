import type { RequestId } from './codex-types'
import { redact } from '../../protocol/src/redact'
import type { PiExtensionUi } from '../../protocol/src/agents'

export type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function asRecord(value: unknown): JsonRecord | null {
  return isRecord(value) ? value : null
}

export function scalarText(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

export function parsePiExtensionUi(value: unknown): PiExtensionUi | undefined {
  const snapshot = asRecord(value)
  if (!snapshot) return
  const strings = (value: unknown) => arrayOf(value).filter((entry): entry is string => typeof entry === 'string' && !!entry)
  const status = strings(snapshot.status)
  const above = strings(snapshot.above)
  const below = strings(snapshot.below)
  if (status.length || above.length || below.length) return { status, above, below }
}

export function idValue(value: unknown): string {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
}

export function asRequestId(value: unknown): RequestId | null {
  return typeof value === 'string' || typeof value === 'number' ? value : null
}

export function indexValue(value: unknown, fallback = 0): number {
  const candidate = typeof value === 'number' ? value : Number(value)
  return Number.isInteger(candidate) && candidate >= 0 ? candidate : fallback
}

export function optionalNumber(value: unknown): number | null | undefined {
  return typeof value === 'number' ? value : value === null ? null : undefined
}

export function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}

export function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export function threadIdFrom(params: JsonRecord): string {
  const nested = asRecord(params.thread)
  return (
    idValue(params.threadId) ||
    idValue(nested?.id) ||
    idValue(params.conversationId) ||
    idValue(params.sessionId)
  )
}

export function turnIdFrom(params: JsonRecord): string {
  const nested = asRecord(params.turn)
  return idValue(params.turnId) || idValue(nested?.id)
}

// clientId 标识同一次用户提交，实时事件和历史条目的原始 id 可能不同。
export function userMessageClientId(item: JsonRecord | null): string {
  return item?.type === 'userMessage' && typeof item.clientId === 'string' ? item.clientId : ''
}

export function itemIdFrom(params: JsonRecord): string {
  const item = asRecord(params.item)
  return (
    userMessageClientId(item) ||
    idValue(params.itemId) ||
    idValue(item?.id) ||
    idValue(params.callId) ||
    idValue(params.approvalId)
  )
}

export function commandText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(scalarText).filter(Boolean).join(' ')
  return ''
}

export function positive(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

export function errorText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() ? redact(value) : undefined
  const record = asRecord(value)
  if (!record) return undefined
  const message = scalarText(record.message)
  const details = scalarText(record.additionalDetails)
  // Codex 的重试通知把重连提示放在 message，服务端原始错误放在 additionalDetails。
  const text = details.trim() && !message.includes(details)
    ? [message, details].filter((part) => part.trim()).join('\n') : message
  return text.trim() ? redact(text) : undefined
}
