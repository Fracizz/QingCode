import { insertImagePlaceholders, uniqueImageName } from '@qn/codex-client'
import { create } from 'zustand'
import { attachmentBytes, IMAGE_BYTES, isDraftImage, MAX_IMAGES, type DraftImage } from './composerLogic'
import { isRecord } from './state'

export type ShareSummary = { id: string; expiresAt: number; hasText: boolean; imageCount: number; issues: string[] }
export type SharePayload = { text: string; images: DraftImage[] }

export function parseShareSummaries(value: unknown): ShareSummary[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, 8).flatMap((item): ShareSummary[] => {
    if (!isRecord(item) || typeof item.id !== 'string' || !/^[a-f\d-]{36}$/.test(item.id) ||
        typeof item.expiresAt !== 'number' || !Number.isFinite(item.expiresAt) || item.expiresAt <= Date.now() ||
        typeof item.hasText !== 'boolean' || typeof item.imageCount !== 'number' ||
        !Number.isInteger(item.imageCount) || item.imageCount < 0 || item.imageCount > MAX_IMAGES) return []
    const issues = Array.isArray(item.issues) ? item.issues.filter((issue): issue is string => typeof issue === 'string') : []
    return [{ id: item.id, expiresAt: item.expiresAt, hasText: item.hasText, imageCount: item.imageCount, issues }]
  })
}

export function parseSharePayload(value: unknown, id: string): SharePayload | undefined {
  if (!isRecord(value) || value.id !== id || typeof value.expiresAt !== 'number' || value.expiresAt <= Date.now() ||
      typeof value.text !== 'string' || value.text.length > 65_536 || !Array.isArray(value.images) ||
      value.images.length > MAX_IMAGES || !value.images.every(isDraftImage) || attachmentBytes(value.images) > IMAGE_BYTES) return undefined
  return { text: value.text, images: value.images }
}

export function appendSharedText(existing: string, text: string): string {
  return [existing, text.replace(/\r\n?/g, '\n')].filter(Boolean).join('\n\n')
}

export function mergeSharedDraft(text: string, images: readonly DraftImage[], shared: SharePayload): SharePayload | undefined {
  if (images.length + shared.images.length > MAX_IMAGES || attachmentBytes(images) + attachmentBytes(shared.images) > IMAGE_BYTES) return undefined
  const names = images.map((image) => image.name)
  const incoming = shared.images.map((image) => {
    const name = uniqueImageName(image.name, names)
    names.push(name)
    return { ...image, name }
  })
  return {
    text: insertImagePlaceholders(appendSharedText(text, shared.text), incoming.map((image) => image.name)).value,
    images: [...images, ...incoming],
  }
}

export type TerminalShareReceiver = {
  requestId: number
  images: boolean
  imageCount: number
  maxUpload: number
  append: (payload: SharePayload) => Promise<boolean>
}

export const useTerminalShareReceiver = create<{ requestId?: number; receiver: TerminalShareReceiver | null }>(() => ({ receiver: null }))
