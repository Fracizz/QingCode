import { t } from '@qn/codex-client'
import type { BrowserPreviewSelection } from '../../../../shared/browserPreview'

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

export function displayPreviewUrl(value: string, original: URL, resolved: URL): string {
  const url = new URL(value)
  if (url.origin === resolved.origin && original.origin !== resolved.origin) {
    // 本地转发端口只服务于预览；地址栏和批注还原为目标机所见的地址。
    return `${original.origin}${url.pathname}${url.search}${url.hash}`
  }
  return url.href
}

export function formatPreviewSelection(selection: BrowserPreviewSelection, url: URL): string {
  // 并不需要查询参数、片段或 URL 认证信息来定位元素。
  const lines = [
    t('页面：{url}', { url: `${url.origin}${url.pathname}` }),
    t('元素：{selector}', { selector: selection.selector }),
    t('尺寸：{width} × {height}', { width: selection.width, height: selection.height }),
  ]
  if (selection.text) lines.push(t('文字：{text}', { text: selection.text }))
  const styles = Object.entries(selection.styles).map(([property, value]) => `${property}: ${value}`)
  if (styles.length) lines.push(t('样式：{styles}', { styles: styles.join(', ') }))
  return lines.join('\n')
}

export function previewScreenshotFile(dataUrl: string | undefined): File | undefined {
  const match = /^data:image\/(png|jpeg|webp);base64,([a-z\d+/=]+)$/i.exec(dataUrl ?? '')
  if (!match) return undefined
  try {
    const [, type, data] = match
    const bytes = Uint8Array.from(atob(data!), (character) => character.charCodeAt(0))
    return new File([bytes], `element.${type === 'jpeg' ? 'jpg' : type}`, { type: `image/${type}` })
  } catch {
    return undefined
  }
}
