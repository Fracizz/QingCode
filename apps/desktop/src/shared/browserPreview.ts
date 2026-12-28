export type BrowserPreviewBounds = { x: number; y: number; width: number; height: number }
export type BrowserPreviewSize = Pick<BrowserPreviewBounds, 'width' | 'height'>
export type BrowserPreviewLayout = BrowserPreviewBounds & { viewport?: BrowserPreviewSize }

export const MIN_PREVIEW_PIXELS = 100
export const MAX_PREVIEW_PIXELS = 4096

export function isPreviewDimension(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_PREVIEW_PIXELS && value <= MAX_PREVIEW_PIXELS
}

export const BROWSER_PREVIEW_ZOOM_LEVELS = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300] as const
export type BrowserPreviewZoomAction = 'in' | 'out' | 'reset'

export function browserPreviewZoomShortcut(key: string): BrowserPreviewZoomAction | undefined {
  switch (key) {
    case '+':
    case '=': return 'in'
    case '-': return 'out'
    case '0': return 'reset'
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0'])

export function isLoopbackUrl(url: URL): boolean {
  return LOOPBACK_HOSTS.has(url.hostname)
}

/**
 * 开发服务常按自己的监听地址生成跳转，如 http://localhost:5173/login，不知道网页是经转发端口打开的。
 * 指向同一服务时返回转发后的地址，其他站点返回 null。localhost、127.0.0.1 等写法视为同一台机器。
 */
export function forwardedPreviewUrl(url: URL, original: URL, forwardedOrigin: string): string | null {
  const sameService = url.protocol === original.protocol && url.port === original.port &&
    (url.hostname === original.hostname || (isLoopbackUrl(url) && isLoopbackUrl(original)))
  return sameService ? `${forwardedOrigin}${url.pathname}${url.search}${url.hash}` : null
}

export type BrowserPickerMode = 'element' | 'region'

export type BrowserPreviewSelection = {
  url: string
  width: number
  height: number
  screenshot?: string
} & ({
  // 框选位置按文档 CSS 像素保存，独立于截图时的视口与缩放。
  region: { x: number; y: number }
} | {
  region?: never
  selector: string
  text: string
  tag: string
  styles: Record<string, string>
})

export type BrowserPreviewMarker = { label: string } & ({ selector: string } | { region: BrowserPreviewBounds })

export type BrowserPreviewError = 'invalid-url' | 'navigation-blocked' | 'load-failed' | 'renderer-gone'

export type BrowserPreviewNavigation = { canGoBack: boolean; canGoForward: boolean }

export type BrowserPreviewEventPayload =
  | { type: 'loading'; loading: true }
  | ({ type: 'loading'; loading: false } & BrowserPreviewNavigation)
  | ({ type: 'navigation'; url: string } & BrowserPreviewNavigation)
  | { type: 'error'; code: BrowserPreviewError }
  // 网页要离开当前转发的站点，由界面决定是否为新地址另建转发。
  | { type: 'error'; code: 'outside-forwarded-origin'; url: string }
  | { type: 'selection'; selection: BrowserPreviewSelection }
  | { type: 'selection-cancelled' }
  | { type: 'zoom'; percent: number }
  | { type: 'window-hidden' }
  | { type: 'login-suggestions'; show: boolean }
  | { type: 'credential-offer'; offer: BrowserCredentialOffer | null }

export type BrowserPreviewEvent = { owner: string } & BrowserPreviewEventPayload

export type BrowserCredential = { id: string; origin: string; username: string }
export type BrowserCredentialInput = Omit<BrowserCredential, 'id'> & { id?: string; password: string }
export type BrowserCredentialOffer = BrowserCredential & { update: boolean }

export type BrowserCredentialImport = {
  id: string
  entries: BrowserCredential[]
  ignored: number
}

export type BrowserCredentialImportResult = {
  accounts: BrowserCredential[]
  added: number
  updated: number
  skipped: number
}

export interface BrowserCredentialsApi {
  list(target: string): Promise<BrowserCredential[]>
  save(target: string, input: BrowserCredentialInput): Promise<BrowserCredential[]>
  remove(target: string, ids: string[]): Promise<BrowserCredential[]>
  previewCsv(target: string): Promise<BrowserCredentialImport | null>
  importCsv(target: string, importId: string, ids: string[], replace: boolean): Promise<BrowserCredentialImportResult>
  discardCsv(target: string, importId: string): Promise<void>
  fill(owner: string, id: string): Promise<boolean>
  answerOffer(owner: string, id: string, save: boolean): Promise<boolean>
}

export interface BrowserPreviewApi {
  open(owner: string, url: string, options?: { lockOrigin?: boolean; credentialsTarget?: string; originalOrigin?: string }): Promise<boolean>
  // 在隔离的网页视图里打开 HTML 文件内容，脚本可运行；文档内不能跳转到其他页面。
  openDocument(owner: string, html: string): Promise<boolean>
  setBounds(owner: string, bounds: BrowserPreviewLayout | null): Promise<void>
  goBack(owner: string): Promise<void>
  goForward(owner: string): Promise<void>
  reload(owner: string): Promise<void>
  zoom(owner: string, action: BrowserPreviewZoomAction): Promise<void>
  // hint 是选取时浮在网页底部的操作提示，由界面按当前语言传入。
  setSelecting(owner: string, selecting: BrowserPickerMode | false, hint?: string): Promise<boolean>
  setMarkers(owner: string, markers: BrowserPreviewMarker[]): Promise<void>
  close(owner: string): Promise<void>
  onEvent(listener: (event: BrowserPreviewEvent) => void): () => void
  credentials?: BrowserCredentialsApi
}
