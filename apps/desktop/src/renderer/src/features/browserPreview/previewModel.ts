import { t } from '@qn/codex-client'
import type { SettingsSendKey } from '../../../../shared/backendApi'
import { MAX_PREVIEW_PIXELS, type BrowserPreviewMarker, type BrowserPreviewSelection, type BrowserPreviewSize } from '../../../../shared/browserPreview'
import { SEND_KEY_BINDINGS } from '../settings/settingsModel'

export type PreviewDevice = 'responsive' | 'tablet' | 'phone'
// 手机比例按长边在前标注，竖屏时用宽度推算高度。
const PHONE_RATIOS = { '19.5:9': 19.5 / 9, '16:9': 16 / 9 }
export type PhoneRatio = keyof typeof PHONE_RATIOS | 'custom'
export type PhoneViewport = BrowserPreviewSize & { ratio: PhoneRatio }

export function maxPhoneWidth(ratio: PhoneRatio): number {
  return ratio === 'custom' ? MAX_PREVIEW_PIXELS : Math.floor(MAX_PREVIEW_PIXELS / PHONE_RATIOS[ratio])
}

export function phonePreset(ratio: keyof typeof PHONE_RATIOS, requestedWidth: number): PhoneViewport {
  const width = Math.min(requestedWidth, maxPhoneWidth(ratio))
  return { ratio, width, height: Math.round(width * PHONE_RATIOS[ratio]) }
}

export function parsePreviewAddress(value: string): URL | null {
  const address = value.trim()
  if (!address || address.length > 4096 || /[\s\\]/.test(address)) return null
  const input = /^\d+(?:$|[/?#])/.test(address) ? `localhost:${address}` : address
  const scheme = /^[a-z][a-z\d+.-]*:/i.exec(input)?.[0]
  const hasPort = /^(?:[a-z\d.-]+|\[[a-f\d:]+\]):\d+(?:$|[/?#])/i.test(input)
  try {
    const url = new URL(scheme && !hasPort ? input : `http://${input}`)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname && !url.username && !url.password && url.port !== '0'
      ? url
      : null
  } catch {
    return null
  }
}

export function replacePreviewOrigin(value: string, from: URL, to: URL): string {
  const url = new URL(value)
  if (url.origin === from.origin && from.origin !== to.origin) {
    return `${to.origin}${url.pathname}${url.search}${url.hash}`
  }
  return url.href
}

export function formatPreviewSelection(selection: BrowserPreviewSelection, url: URL): string {
  // 并不需要查询参数、片段或 URL 认证信息来定位元素。
  const lines = [
    t('页面：{url}', { url: `${url.origin}${url.pathname}` }),
    selection.region ? t('矩形区域：页面左上角起算，x={x}，y={y}（CSS 像素）', selection.region)
      : t('元素：{selector}', { selector: selection.selector }),
    t('尺寸：{width} × {height}', { width: selection.width, height: selection.height }),
  ]
  if (selection.region) return lines.join('\n')
  if (selection.text) lines.push(t('文字：{text}', { text: selection.text }))
  const styles = Object.entries(selection.styles).map(([property, value]) => `${property}: ${value}`)
  if (styles.length) lines.push(t('样式：{styles}', { styles: styles.join(', ') }))
  return lines.join('\n')
}

export function previewScreenshotFile(dataUrl: string | undefined, name: 'element' | 'region' = 'element'): File | undefined {
  const match = /^data:image\/(png|jpeg|webp);base64,([a-z\d+/=]+)$/i.exec(dataUrl ?? '')
  if (!match) return undefined
  try {
    const [, type, data] = match
    const bytes = Uint8Array.from(atob(data!), (character) => character.charCodeAt(0))
    return new File([bytes], `${name}.${type === 'jpeg' ? 'jpg' : type}`, { type: `image/${type}` })
  } catch {
    return undefined
  }
}

type AnnotationKey = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>

// 批注输入框的回车行为与对话输入框的「发送快捷键」设置保持一致。
// 发送键确认当前这一处并收起，备用发送键把全部批注一次加入草稿。
export function annotationKeyAction(event: AnnotationKey, sendKey: SettingsSendKey, composing: boolean): 'confirm' | 'submitAll' | 'newline' | null {
  if (event.key !== 'Enter' || composing || event.altKey) return null
  const shortcut = `${event.ctrlKey || event.metaKey ? 'Ctrl+' : ''}${event.shiftKey ? 'Shift+' : ''}Enter`
  const { send, newline, alternate } = SEND_KEY_BINDINGS[sendKey]
  if (shortcut === send) return 'confirm'
  if (shortcut === alternate) return 'submitAll'
  // 原生文本框只会对 Enter 和 Shift+Enter 换行，Ctrl+Enter 换行要手动插入。
  return shortcut === newline && shortcut.startsWith('Ctrl+') ? 'newline' : null
}

export type PreviewNote = {
  id: string
  selection: BrowserPreviewSelection
  url: URL
  comment: string
  includeScreenshot: boolean
}

const samePage = (a: URL, b: URL) => a.origin === b.origin && a.pathname === b.pathname

// 加入新选取的元素：重选时替换原元素并保留意见；同页同一元素不重复添加，直接定位到已有的那一处。
export function upsertPreviewNote(
  notes: PreviewNote[], picked: Pick<PreviewNote, 'selection' | 'url'>, replaceId: string | null, createId: () => string,
): { notes: PreviewNote[]; id: string } {
  const replaced = replaceId ? notes.find((note) => note.id === replaceId) : undefined
  const { selection } = picked
  const existing = replaced ?? notes.find((note) => !selection.region && !note.selection.region &&
    note.selection.selector === selection.selector && samePage(note.url, picked.url))
  if (existing) {
    return { id: existing.id, notes: notes.map((note) => note === existing ? { ...note, ...picked, includeScreenshot: true } : note) }
  }
  const id = createId()
  return { id, notes: [...notes, { id, ...picked, comment: '', includeScreenshot: true }] }
}

// 网页里只标出当前页面上的批注，编号沿用批注列表里的序号。
export function previewMarkers(notes: PreviewNote[], page: string): BrowserPreviewMarker[] {
  let current: URL
  try {
    current = new URL(page)
  } catch {
    return []
  }
  return notes.flatMap<BrowserPreviewMarker>(({ url, selection }, index) => {
    if (!samePage(url, current)) return []
    const label = String(index + 1)
    return selection.region
      ? [{ label, region: { ...selection.region, width: selection.width, height: selection.height } }]
      : [{ label, selector: selection.selector }]
  })
}
