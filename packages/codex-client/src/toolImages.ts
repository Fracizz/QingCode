import { t } from '../../protocol/src/i18n'
import type { ItemView } from './conversationState'
import { asRecord, scalarText } from './conversationPayload'
import { basename, extname, isAbsolutePath, isHomePath, joinPath, normalizePath, projectPathKey } from './fileLocations'
import { toolStepKind } from './toolSteps'

/** An image shown next to a tool step: read from the target by path, or embedded in the tool result. */
export type ToolImage = { key: string; name: string } & ({ path: string } | { src: string })

const RASTER_EXTENSION = /^\.(?:png|jpe?g|gif|webp)$/i
const RASTER_DATA_URL = /^data:image\/(?:png|jpeg|gif|webp);base64,/i
const RASTER_MIME = /^image\/(?:png|jpeg|gif|webp)$/i
const NETWORK_PATH = /^[\\/]{2}/
const MAX_RESULT_IMAGES = 8

export const isRasterImagePath = (path: string): boolean => RASTER_EXTENSION.test(extname(path))

/** Codex reports `inputImage`, MCP servers report `image` with data and mimeType. Remote URLs are never loaded. */
function embeddedImage(raw: unknown): string | undefined {
  const entry = asRecord(raw)
  if (entry?.type === 'inputImage') {
    const url = scalarText(entry.imageUrl)
    return RASTER_DATA_URL.test(url) ? url : undefined
  }
  if (entry?.type !== 'image') return undefined
  const data = scalarText(entry.data)
  const mime = scalarText(entry.mimeType)
  return data && RASTER_MIME.test(mime) ? `data:${mime.toLowerCase()};base64,${data}` : undefined
}

/** Images inside a tool result. `omitted` counts the ones the target service left out because of their size. */
export function resultImages(content: readonly unknown[]): { images?: string[]; omittedImages?: number } {
  const all = content.flatMap((entry) => embeddedImage(entry) ?? [])
  const images = all.slice(0, MAX_RESULT_IMAGES)
  const omitted = all.length - images.length + content.filter((entry) => asRecord(entry)?.type === 'imageOmitted').length
  return { ...(images.length ? { images } : {}), ...(omitted ? { omittedImages: omitted } : {}) }
}

/** The bare base64 payload of a generated image, recognised by its leading bytes. */
export function base64ImageUrl(data: string): string | undefined {
  const mime = data.startsWith('iVBORw0KGgo') ? 'png' : data.startsWith('/9j/') ? 'jpeg'
    : data.startsWith('UklGR') ? 'webp' : data.startsWith('R0lGOD') ? 'gif' : undefined
  return mime && `data:image/${mime};base64,${data}`
}

/** Absolute path of the image a step opened. */
function viewedImagePath(item: Extract<ItemView, { kind: 'other' }>, cwd: string): string | undefined {
  const target = item.toolDetails?.target
  if (!target || !isRasterImagePath(target) || isHomePath(target)) return undefined
  if (item.type !== 'imageGeneration' && toolStepKind(item) !== 'read') return undefined
  // Thumbnails load on their own, so they never reach out to another network host.
  if (NETWORK_PATH.test(target) && !NETWORK_PATH.test(cwd)) return undefined
  if (isAbsolutePath(target)) return normalizePath(target)
  return isAbsolutePath(cwd) ? joinPath(cwd, target) : undefined
}

/**
 * Images opened or returned by the given steps, in order. The same file read twice is listed once.
 * Without `showViewed` only the images an agent generated are left, since those are its output.
 */
export function toolImages(items: readonly ItemView[], cwd = '', showViewed = true): ToolImage[] {
  const images: ToolImage[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (item.kind !== 'other' || !item.toolDetails || (!showViewed && item.type !== 'imageGeneration')) continue
    const embedded = item.toolDetails.images ?? []
    embedded.forEach((src, index) => images.push({ key: `${item.id}:${index}`, name: toolImageName(item, index), src }))
    // Running and failed steps have not opened their file.
    if (embedded.length || item.status !== 'completed') continue
    const path = viewedImagePath(item, cwd)
    const key = path && projectPathKey(path)
    if (!path || !key || seen.has(key)) continue
    seen.add(key)
    images.push({ key, name: basename(path), path })
  }
  return images
}

function toolImageName(item: Extract<ItemView, { kind: 'other' }>, index: number): string {
  const target = item.toolDetails?.target
  if (target && isRasterImagePath(target)) return basename(target)
  const type = /^data:image\/(\w+)/.exec(item.toolDetails?.images?.[index] ?? '')?.[1] ?? 'png'
  return `${(item.toolDetails?.name ?? item.type).split(/__| · /).at(-1)}-${index + 1}.${type === 'jpeg' ? 'jpg' : type}`
}

/** Shown in the step details when the target service left images out of the result. */
export function omittedImagesLabel(count: number): string {
  return count === 1 ? t('1 张图片超过大小或数量上限，未显示') : t('{count} 张图片超过大小或数量上限，未显示', { count })
}
