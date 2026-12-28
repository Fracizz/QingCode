import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { clearTimeout, setTimeout } from 'node:timers'
import { dialog, ipcMain, session, WebContentsView, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { t } from '@qn/protocol'
import { findBrowserLoginFields } from '../shared/browserLoginForm'
import { BROWSER_PREVIEW_ZOOM_LEVELS, browserPreviewZoomShortcut, forwardedPreviewUrl, isPreviewDimension,
  type BrowserCredentialInput, type BrowserPreviewBounds, type BrowserPreviewEvent, type BrowserPreviewEventPayload,
  type BrowserPickerMode, type BrowserPreviewLayout, type BrowserPreviewMarker, type BrowserPreviewNavigation, type BrowserPreviewZoomAction } from '../shared/browserPreview'
import { fillBrowserCredential } from './browserCredentialFill'
import { BrowserCredentials, browserCredentialOrigin, browserCredentialTarget } from './browserCredentials'
import { cancelBrowserPicker, pickBrowserElement, restoreBrowserMarkers, showBrowserMarkers, type BrowserPickerResult } from './browserPreviewPicker'

const PICKER_WORLD = 1001
const CREDENTIAL_WORLD = 1002
const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024
const MAX_SCREENSHOT_EDGE = 1600
const SCREENSHOT_TIMEOUT_MS = 1500
const MAX_MARKERS = 50
const CREDENTIAL_OFFER_TIMEOUT_MS = 120_000
// 只限制网页预览运行的 HTML；base64 后仍低于 Chromium 2 MiB 的 URL 长度上限。
const MAX_DOCUMENT_BYTES = 1024 * 1024

function isCredentialId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36
}

function isCredentialSelection(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(isCredentialId)
}

function readMarkers(value: unknown): BrowserPreviewMarker[] | null {
  if (!Array.isArray(value) || value.length > MAX_MARKERS) return null
  const markers: BrowserPreviewMarker[] = []
  for (const item of value as unknown[]) {
    if (!item || typeof item !== 'object') return null
    const { label } = item as Partial<BrowserPreviewMarker>
    if (typeof label !== 'string' || label.length > 8) return null
    if ('region' in item) {
      const region = readBounds(item.region)
      if (!region) return null
      markers.push({ region, label })
    } else {
      if (!('selector' in item) || typeof item.selector !== 'string' || !item.selector || item.selector.length > 500) return null
      markers.push({ selector: item.selector, label })
    }
  }
  return markers
}

function parseUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 4096) return null
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password ? url : null
  } catch {
    return null
  }
}

function readBounds(value: unknown): BrowserPreviewBounds | null {
  if (!value || typeof value !== 'object') return null
  const { x, y, width, height } = value as Partial<BrowserPreviewBounds>
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number' ||
    !Number.isFinite(x) || !Number.isFinite(y) || !(width > 0 && width <= 100_000) || !(height > 0 && height <= 100_000)) return null
  return { x, y, width, height }
}

function readLayout(value: unknown): BrowserPreviewLayout | null {
  const bounds = readBounds(value)
  if (!bounds) return null
  const viewport = (value as BrowserPreviewLayout).viewport
  if (!viewport || !isPreviewDimension(viewport.width) || !isPreviewDimension(viewport.height)) return bounds
  return { ...bounds, viewport: { width: viewport.width, height: viewport.height } }
}

function clipBounds(bounds: BrowserPreviewBounds, width: number, height: number, zoom: number): BrowserPreviewBounds | null {
  const x = Math.max(0, Math.ceil(bounds.x * zoom))
  const y = Math.max(0, Math.ceil(bounds.y * zoom))
  const right = Math.min(width, Math.floor((bounds.x + bounds.width) * zoom))
  const bottom = Math.min(height, Math.floor((bounds.y + bounds.height) * zoom))
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null
}

function browserPartition(target: string | null, forwardedOrigin: string | null, lockOrigin: boolean): string | undefined {
  if (!target || (lockOrigin && !forwardedOrigin)) return undefined
  // SSH 站点在浏览器里共用回环主机名，须按远端原始站点隔离 Cookie。
  const scope = lockOrigin ? [target, forwardedOrigin] : [target]
  return `persist:qn-preview-${createHash('sha256').update(JSON.stringify(scope)).digest('hex')}`
}

class DesktopBrowserPreview {
  private readonly previewSession: Electron.Session
  private readonly view: WebContentsView
  private readonly contents: Electron.WebContents
  private bounds: BrowserPreviewLayout | null = null
  private viewportScale: number | null = null
  private zoomIndex = BROWSER_PREVIEW_ZOOM_LEVELS.indexOf(100)
  private lockedOrigin: string | null = null
  // 转发前的站点，用来识别网页按原地址发起的跳转。
  private forwardedFrom: URL | null = null
  private credentialScope: { target: string; forwardedOrigin: string | null } | null = null
  private submittedLogin: symbol | null = null
  private credentialOffer: { id: string; target: string; input: BrowserCredentialInput; timeout: ReturnType<typeof setTimeout> } | null = null
  private navigation = 0
  // 打开 HTML 文件时的 data: 地址；为空表示普通网页模式。
  private documentUrl: string | null = null
  private selection: symbol | null = null
  private closed = false

  constructor(private readonly window: BrowserWindow, readonly owner: string, private readonly onClose: () => void,
    private readonly credentials: BrowserCredentials, loginPreload: string | undefined, readonly partition?: string) {
    this.previewSession = session.fromPartition(partition ?? `qn-preview-${randomUUID()}`)
    this.view = new WebContentsView({ webPreferences: {
      session: this.previewSession,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      disableDialogs: true,
      preload: loginPreload,
    } })
    this.contents = this.view.webContents
    this.contents.setZoomMode('isolated')
    this.contents.ipc.on('browser-preview:page-zoom', (event, action: unknown) => {
      if (event.senderFrame && event.senderFrame === this.contents.mainFrame &&
        (action === 'in' || action === 'out' || action === 'reset')) this.zoom(action)
    })
    if (loginPreload) this.contents.ipc.on('browser-preview:login-suggestions', (event, show: unknown) => {
      const frame = event.senderFrame
      if (!frame || frame !== this.contents.mainFrame || !this.credentialScope || this.closed || typeof show !== 'boolean') return
      if (show && (!this.view.getVisible() || this.selection || frame.url !== this.contents.getURL())) return
      this.report({ type: 'login-suggestions', show })
    })
    if (loginPreload) this.contents.ipc.on('browser-preview:login-submitted', (event, input: unknown) => {
      const frame = event.senderFrame
      if (!frame || frame !== this.contents.mainFrame) return
      void this.offerSubmittedLogin(frame.url, input).catch(() => {})
    })
    this.previewSession.setPermissionCheckHandler(() => false)
    this.previewSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    this.previewSession.on('will-download', this.rejectDownload)
    // 在请求层改写，表单提交和 307 跳转能保留方法与正文。
    this.previewSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'], types: ['mainFrame'] }, (details, callback) => {
      const url = parseUrl(details.url)
      const redirectURL = url && this.forwardedUrl(url)
      callback(redirectURL ? { redirectURL } : {})
    })
    this.contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    this.contents.on('will-frame-navigate', this.checkNavigation)
    this.contents.on('will-redirect', this.checkNavigation)
    this.contents.on('will-prevent-unload', (event) => event.preventDefault())
    this.contents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
      if (!isMainFrame) return
      this.navigation += 1
      if (!isSameDocument) this.cancelSelection()
    })
    this.contents.on('did-navigate', (_event, url) => {
      // 新文档可能换了渲染进程，需重新应用手机视口。
      if (this.bounds?.viewport) this.updateBounds()
      this.reportNavigation(url)
    })
    this.contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (!isMainFrame) return
      this.cancelSelection()
      this.reportNavigation(url)
    })
    this.contents.on('did-start-loading', () => this.report({ type: 'loading', loading: true }))
    this.contents.on('did-stop-loading', () => this.report({ type: 'loading', loading: false, ...this.navigationState() }))
    this.contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) this.report({ type: 'error', code: 'load-failed' })
    })
    const guestClosed = () => {
      this.report({ type: 'error', code: 'renderer-gone' })
      this.close()
    }
    this.contents.on('render-process-gone', guestClosed)
    this.contents.once('destroyed', guestClosed)
    this.contents.on('before-mouse-event', (event, mouse) => {
      const modifiers = mouse.modifiers ?? []
      if (mouse.type !== 'mouseWheel' || modifiers.includes('alt') || modifiers.includes('shift')) return
      const control = modifiers.includes('control') || modifiers.includes('ctrl')
      const command = process.platform === 'darwin' && (modifiers.includes('meta') || modifiers.includes('command') || modifiers.includes('cmd'))
      const { deltaY } = mouse as Electron.MouseWheelInputEvent
      if ((!control && !command) || !deltaY || !Number.isFinite(deltaY)) return
      event.preventDefault()
      this.zoom(deltaY < 0 ? 'in' : 'out')
    })
    this.contents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && !input.isComposing && !input.alt && (input.control || (process.platform === 'darwin' && input.meta))) {
        const action = browserPreviewZoomShortcut(input.key)
        if (action) {
          event.preventDefault()
          this.zoom(action)
          return
        }
      }
      if (input.key !== 'Escape' || input.type !== 'keyDown' || !this.selection) return
      event.preventDefault()
      this.cancelSelection(true)
    })
    this.view.setVisible(false)
    window.contentView.addChildView(this.view)
    window.on('resize', this.updateBounds)
    window.on('hide', this.onWindowHidden)
    window.once('closed', this.close)
    window.webContents.on('did-start-navigation', this.onWindowNavigation)
    window.webContents.on('render-process-gone', this.close)
  }

  open(url: URL, lockOrigin: boolean, credentialsTarget: string | null, originalOrigin: string | null): void {
    this.cancelSelection()
    this.clearCredentialOffer()
    this.documentUrl = null
    this.lockedOrigin = lockOrigin ? url.origin : null
    this.forwardedFrom = lockOrigin && originalOrigin ? new URL(originalOrigin) : null
    this.credentialScope = credentialsTarget && (!lockOrigin || originalOrigin)
      ? { target: credentialsTarget, forwardedOrigin: lockOrigin ? originalOrigin : null }
      : null
    void this.contents.loadURL(url.href).catch(() => {
      // 主页面加载失败由 did-fail-load 上报。
    })
  }

  async fillCredential(id: string): Promise<boolean> {
    const scope = this.credentialScope
    if (!scope || this.closed || this.contents.isLoadingMainFrame()) return false
    const url = parseUrl(this.contents.getURL())
    if (!url || (this.lockedOrigin && url.origin !== this.lockedOrigin)) return false
    const navigation = this.navigation
    const record = await this.credentials.find(scope.target, scope.forwardedOrigin ?? url.origin, id)
    // 解密期间若发生导航、转发切换或关闭，不向新页面发送凭据。
    if (!record || this.closed || scope !== this.credentialScope || navigation !== this.navigation ||
      this.contents.isLoadingMainFrame() || this.contents.getURL() !== url.href) return false
    const args = [url.href, record.username, record.password].map((value) => JSON.stringify(value)).join(', ')
    return await this.contents.executeJavaScriptInIsolatedWorld(CREDENTIAL_WORLD, [
      { code: `(${fillBrowserCredential.toString()})(${args}, ${findBrowserLoginFields.toString()})` },
    ]).then((result) => result === true, () => false)
  }

  private async offerSubmittedLogin(frameUrl: string, value: unknown): Promise<void> {
    const scope = this.credentialScope
    const origin = browserCredentialOrigin(frameUrl)
    if (!scope || !origin || this.closed || !this.view.getVisible() || !this.window.isFocused() || this.selection ||
      (this.lockedOrigin && origin !== this.lockedOrigin) || !value || typeof value !== 'object') return
    const candidate = value as Partial<BrowserCredentialInput>
    const { username, password } = candidate
    if (candidate.origin !== origin || typeof username !== 'string' || username.length > 512 ||
      typeof password !== 'string' || !password || password.length > 4096) return

    this.clearCredentialOffer()
    const submission = Symbol()
    this.submittedLogin = submission
    // SSH 页面记录远端原始站点，临时转发端口下次可能变化。
    const site = scope.forwardedOrigin ?? origin
    const existing = await this.credentials.findAccount(scope.target, site, username)
    if (this.submittedLogin !== submission || existing?.password === password) return
    const id = randomUUID()
    const timeout = setTimeout(() => this.clearCredentialOffer(), CREDENTIAL_OFFER_TIMEOUT_MS)
    timeout.unref()
    this.credentialOffer = { id, target: scope.target, input: { id: existing?.id, origin: site, username, password }, timeout }
    this.report({ type: 'credential-offer', offer: { id, origin: site, username, update: !!existing } })
  }

  private clearCredentialOffer(): void {
    this.submittedLogin = null
    const offer = this.credentialOffer
    if (!offer) return
    clearTimeout(offer.timeout)
    this.credentialOffer = null
    this.report({ type: 'credential-offer', offer: null })
  }

  async answerCredentialOffer(id: string, save: boolean): Promise<boolean> {
    const offer = this.credentialOffer
    if (!offer || offer.id !== id || (save && !this.window.isFocused())) return false
    this.clearCredentialOffer()
    if (save) await this.credentials.save(offer.target, offer.input)
    return true
  }

  openDocument(html: string): void {
    this.cancelSelection()
    this.clearCredentialOffer()
    this.lockedOrigin = null
    this.forwardedFrom = null
    // 文件文档不属于任何站点，不能填充网站账号。
    this.credentialScope = null
    // data: 文档是不透明源，读不到应用和其他站点的存储；会话分区、权限和下载限制与网页模式相同。
    this.documentUrl = `data:text/html;charset=utf-8;base64,${Buffer.from(html, 'utf8').toString('base64')}`
    void this.contents.loadURL(this.documentUrl).catch(() => {
      // 主页面加载失败由 did-fail-load 上报。
    })
  }

  reload(): void {
    this.cancelSelection()
    this.contents.reload()
  }

  zoom(action: BrowserPreviewZoomAction): void {
    if (!this.view.getVisible()) return
    const index = action === 'reset' ? BROWSER_PREVIEW_ZOOM_LEVELS.indexOf(100) :
      Math.max(0, Math.min(BROWSER_PREVIEW_ZOOM_LEVELS.length - 1, this.zoomIndex + (action === 'in' ? 1 : -1)))
    if (index === this.zoomIndex) return
    const percent = BROWSER_PREVIEW_ZOOM_LEVELS[index]!
    this.zoomIndex = index
    this.contents.setZoomFactor(percent / 100)
    this.report({ type: 'zoom', percent })
  }

  navigateHistory(offset: -1 | 1): void {
    if (!this.canNavigateHistory(offset)) return
    this.cancelSelection()
    this.contents.navigationHistory.goToOffset(offset)
  }

  setBounds(bounds: BrowserPreviewLayout | null): void {
    this.bounds = bounds
    this.updateBounds()
  }

  setSelecting(selecting: BrowserPickerMode | false, accent: string, hint: string): boolean {
    if (!selecting) {
      this.cancelSelection(true)
      return true
    }
    if (this.selection) return true
    if (!this.view.getVisible() || this.contents.isLoadingMainFrame() || !parseUrl(this.contents.getURL())) return false
    const selection = Symbol()
    this.selection = selection
    this.contents.focus()
    void this.finishSelection(selection, accent, hint, selecting)
    return true
  }

  setMarkers(markers: BrowserPreviewMarker[], accent: string): void {
    if (this.closed || this.contents.isDestroyed()) return
    void this.contents.executeJavaScriptInIsolatedWorld(PICKER_WORLD, [
      { code: `(${showBrowserMarkers.toString()})(${JSON.stringify(markers)}, ${JSON.stringify(accent)})` },
    ]).catch(() => {})
  }

  close = (): void => {
    if (this.closed) return
    this.closed = true
    this.selection = null
    this.clearCredentialOffer()
    this.onClose()
    this.window.off('resize', this.updateBounds)
    this.window.off('hide', this.onWindowHidden)
    this.window.off('closed', this.close)
    if (!this.window.isDestroyed()) {
      this.window.webContents.off('did-start-navigation', this.onWindowNavigation)
      this.window.webContents.off('render-process-gone', this.close)
      this.window.contentView.removeChildView(this.view)
    }
    if (!this.contents.isDestroyed()) this.contents.close()
    this.previewSession.off('will-download', this.rejectDownload)
    this.previewSession.webRequest.onBeforeRequest(null)
    if (this.partition) {
      this.previewSession.flushStorageData()
      void this.previewSession.cookies.flushStore().catch(() => {})
    } else {
      void this.previewSession.clearData().catch(() => {})
    }
  }

  private onWindowNavigation = ({ isMainFrame, isSameDocument }: { isMainFrame: boolean; isSameDocument: boolean }): void => {
    if (isMainFrame && !isSameDocument) this.close()
  }

  private onWindowHidden = (): void => {
    if (this.window.isMinimized()) return
    this.report({ type: 'window-hidden' })
    this.close()
  }

  private rejectDownload = (event: Electron.Event): void => event.preventDefault()

  private forwardedUrl(url: URL): string | null {
    if (!this.lockedOrigin || !this.forwardedFrom || url.origin === this.lockedOrigin) return null
    return forwardedPreviewUrl(url, this.forwardedFrom, this.lockedOrigin)
  }

  private checkNavigation = (event: Electron.Event<{ url: string; isMainFrame: boolean }>): void => {
    const url = parseUrl(event.url)
    if (!event.isMainFrame && (event.url === 'about:blank' || event.url === 'about:srcdoc')) return
    if (this.documentUrl && event.isMainFrame) {
      // 文档只允许页内锚点跳转，链接和脚本跳转都会离开文件内容。
      if (event.url.split('#')[0] === this.documentUrl) return
      event.preventDefault()
      this.report({ type: 'error', code: 'navigation-blocked' })
      return
    }
    if (url && (!event.isMainFrame || !this.lockedOrigin || url.origin === this.lockedOrigin || this.forwardedUrl(url))) return
    event.preventDefault()
    if (!event.isMainFrame) return
    this.report(url ? { type: 'error', code: 'outside-forwarded-origin', url: url.href } : { type: 'error', code: 'navigation-blocked' })
  }

  private updateBounds = (): void => {
    if (this.closed) return
    const { width, height } = this.window.getContentBounds()
    const zoom = this.window.webContents.getZoomFactor()
    const bounds = this.bounds && clipBounds(this.bounds, width, height, zoom)
    if (bounds) {
      this.view.setBounds(bounds)
      const viewport = this.bounds?.viewport
      if (viewport) {
        // 面板只决定显示比例，网页排版仍使用指定的 CSS 像素。网页自身的缩放独立生效。
        const scale = Math.min(bounds.width / viewport.width, bounds.height / viewport.height)
        this.contents.enableDeviceEmulation({
          screenPosition: 'desktop', screenSize: viewport, viewSize: viewport,
          viewPosition: { x: 0, y: 0 }, deviceScaleFactor: 0, scale,
        })
        this.viewportScale = scale
      } else if (this.viewportScale !== null) {
        this.contents.disableDeviceEmulation()
        this.viewportScale = null
      }
      this.view.setVisible(true)
    } else {
      if (this.contents.isFocused()) this.window.webContents.focus()
      this.view.setVisible(false)
      this.cancelSelection()
    }
  }

  private report(event: BrowserPreviewEventPayload): void {
    if (!this.closed && !this.window.isDestroyed() && !this.window.webContents.isDestroyed()) {
      this.window.webContents.send('browser-preview:event', { owner: this.owner, ...event })
    }
  }

  private reportNavigation(value: string): void {
    if (parseUrl(value)) this.report({ type: 'navigation', url: value, ...this.navigationState() })
  }

  private navigationState(): BrowserPreviewNavigation {
    return { canGoBack: this.canNavigateHistory(-1), canGoForward: this.canNavigateHistory(1) }
  }

  private canNavigateHistory(offset: -1 | 1): boolean {
    const history = this.contents.navigationHistory
    if (this.documentUrl || !history.canGoToOffset(offset)) return false
    const destination = parseUrl(history.getEntryAtIndex(history.getActiveIndex() + offset)?.url)
    return !!destination && (!this.lockedOrigin || destination.origin === this.lockedOrigin)
  }

  private cancelSelection(focusWindow = false): void {
    if (!this.selection) return
    this.selection = null
    void this.contents.executeJavaScriptInIsolatedWorld(PICKER_WORLD, [{ code: `(${cancelBrowserPicker.toString()})()` }]).catch(() => {})
    if (focusWindow) this.window.webContents.focus()
    this.report({ type: 'selection-cancelled' })
  }

  private async finishSelection(selection: symbol, accent: string, hint: string, mode: BrowserPickerMode): Promise<void> {
    const item: BrowserPickerResult | null = await this.contents.executeJavaScriptInIsolatedWorld(PICKER_WORLD, [
      { code: `(${pickBrowserElement.toString()})(${JSON.stringify(accent)}, ${JSON.stringify(hint)}, ${JSON.stringify(mode)})` },
    ]).catch(() => null)
    if (this.selection !== selection) return
    if (!item) {
      this.selection = null
      this.window.webContents.focus()
      this.report({ type: 'selection-cancelled' })
      return
    }
    const { bounds, ...details } = item
    const screenshot = await this.capture(bounds, selection).catch(() => undefined)
    void this.contents.executeJavaScriptInIsolatedWorld(PICKER_WORLD, [{ code: `(${restoreBrowserMarkers.toString()})()` }]).catch(() => {})
    if (this.selection !== selection) return
    this.selection = null
    this.window.webContents.focus()
    this.report({ type: 'selection', selection: { ...details, ...(screenshot ? { screenshot } : {}) } })
  }

  private async capture(bounds: BrowserPreviewBounds, selection: symbol): Promise<string | undefined> {
    const { width, height } = this.view.getBounds()
    const rect = clipBounds(bounds, width, height, this.contents.getZoomFactor() * (this.viewportScale ?? 1))
    if (!rect) return undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), SCREENSHOT_TIMEOUT_MS) })
    // 移除选框后合成器可能仍保留上一帧。等一次完整的绘制周期，再截取无标记的画面。
    const capture = this.contents.executeJavaScriptInIsolatedWorld(PICKER_WORLD, [{
      code: 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
    }]).then(() => this.selection === selection ? this.contents.capturePage(rect) : undefined)
    const image = await Promise.race([capture, timeout]).finally(() => clearTimeout(timer))
    if (!image || image.isEmpty()) return undefined
    const size = image.getSize()
    const scale = MAX_SCREENSHOT_EDGE / Math.max(size.width, size.height)
    const resized = scale < 1 ? image.resize(size.width >= size.height ? { width: MAX_SCREENSHOT_EDGE } : { height: MAX_SCREENSHOT_EDGE }) : image
    const png = resized.toPNG()
    if (png.byteLength <= MAX_SCREENSHOT_BYTES) return `data:image/png;base64,${png.toString('base64')}`
    const jpeg = resized.toJPEG(84)
    return jpeg.byteLength <= MAX_SCREENSHOT_BYTES ? `data:image/jpeg;base64,${jpeg.toString('base64')}` : undefined
  }
}

export function registerBrowserPreviewIpc(getWindow: () => BrowserWindow | null, preloadDirectory: string): void {
  let preview: DesktopBrowserPreview | null = null
  const credentials = new BrowserCredentials()
  const senderWindow = (event: IpcMainInvokeEvent): BrowserWindow | null => {
    const window = getWindow()
    return window && !window.isDestroyed() && event.sender === window.webContents &&
      event.senderFrame === window.webContents.mainFrame ? window : null
  }
  const active = (event: IpcMainInvokeEvent, owner: unknown): DesktopBrowserPreview | null =>
    senderWindow(event) && preview?.owner === owner ? preview : null

  ipcMain.handle('browser-preview:open', (event, owner: unknown, value: unknown, options: unknown) => {
    const window = senderWindow(event)
    if (!window?.isVisible() || typeof owner !== 'string' || !owner || owner.length > 128) return false
    const url = parseUrl(value)
    if (!url) {
      event.sender.send('browser-preview:event', { owner, type: 'error', code: 'invalid-url' } satisfies BrowserPreviewEvent)
      return false
    }
    const config = options && typeof options === 'object' ? options as Record<string, unknown> : {}
    const lockOrigin = config.lockOrigin === true
    const target = browserCredentialTarget(config.credentialsTarget)
    const originalOrigin = browserCredentialOrigin(config.originalOrigin)
    const partition = browserPartition(target, originalOrigin, lockOrigin)
    if (preview?.owner !== owner || preview.partition !== partition) {
      preview?.close()
      preview = new DesktopBrowserPreview(window, owner, () => { preview = null }, credentials, join(preloadDirectory, 'browserLogin.cjs'), partition)
    }
    preview.open(url, lockOrigin, target, originalOrigin)
    return true
  })
  ipcMain.handle('browser-preview:open-document', (event, owner: unknown, html: unknown) => {
    const window = senderWindow(event)
    if (!window?.isVisible() || typeof owner !== 'string' || !owner || owner.length > 128) return false
    if (typeof html !== 'string' || Buffer.byteLength(html, 'utf8') > MAX_DOCUMENT_BYTES) {
      event.sender.send('browser-preview:event', { owner, type: 'error', code: 'invalid-url' } satisfies BrowserPreviewEvent)
      return false
    }
    if (preview?.owner !== owner || preview.partition) {
      preview?.close()
      preview = new DesktopBrowserPreview(window, owner, () => { preview = null }, credentials, join(preloadDirectory, 'browserLogin.cjs'))
    }
    preview.openDocument(html)
    return true
  })
  ipcMain.handle('browser-preview:bounds', (event, owner: unknown, bounds: unknown) => active(event, owner)?.setBounds(readLayout(bounds)))
  ipcMain.handle('browser-preview:back', (event, owner: unknown) => active(event, owner)?.navigateHistory(-1))
  ipcMain.handle('browser-preview:forward', (event, owner: unknown) => active(event, owner)?.navigateHistory(1))
  ipcMain.handle('browser-preview:reload', (event, owner: unknown) => active(event, owner)?.reload())
  ipcMain.handle('browser-preview:zoom', (event, owner: unknown, action: unknown) => {
    if (action === 'in' || action === 'out' || action === 'reset') active(event, owner)?.zoom(action)
  })
  ipcMain.handle('browser-preview:select', (event, owner: unknown, selecting: unknown, accent: unknown, hint: unknown) =>
    (selecting === false || selecting === 'element' || selecting === 'region') && (active(event, owner)?.setSelecting(selecting,
      typeof accent === 'string' && accent.length < 128 ? accent : '',
      typeof hint === 'string' && hint.length <= 200 ? hint : '') ?? false))
  ipcMain.handle('browser-preview:markers', (event, owner: unknown, markers: unknown, accent: unknown) => {
    const list = readMarkers(markers)
    if (list) active(event, owner)?.setMarkers(list, typeof accent === 'string' && accent.length < 128 ? accent : '')
  })
  ipcMain.handle('browser-preview:close', (event, owner: unknown) => active(event, owner)?.close())
  ipcMain.handle('browser-preview:credentials-list', (event, value: unknown) => {
    const target = browserCredentialTarget(value)
    if (senderWindow(event) && target) return credentials.list(target)
    throw new Error('Invalid browser credential request')
  })
  ipcMain.handle('browser-preview:credentials-save', (event, value: unknown, input: unknown) => {
    const target = browserCredentialTarget(value)
    if (senderWindow(event) && target) return credentials.save(target, input)
    throw new Error('Invalid browser credential request')
  })
  ipcMain.handle('browser-preview:credentials-remove', (event, value: unknown, ids: unknown) => {
    const target = browserCredentialTarget(value)
    if (senderWindow(event) && target && isCredentialSelection(ids)) return credentials.remove(target, ids)
    throw new Error('Invalid browser credential request')
  })
  ipcMain.handle('browser-preview:credentials-preview-csv', async (event, value: unknown) => {
    const target = browserCredentialTarget(value)
    const window = senderWindow(event)
    if (!window?.isFocused() || !target) throw new Error('Invalid browser credential request')
    const result = await dialog.showOpenDialog(window, {
      title: t('选择密码 CSV 文件'),
      filters: [{ name: 'CSV', extensions: ['csv'] }],
      properties: ['openFile'],
    })
    if (result.canceled || !result.filePaths[0] || senderWindow(event) !== window) return null
    // 文件路径和密码一直留在主进程，渲染端只预览网站和账号。
    return credentials.previewCsv(target, result.filePaths[0]).catch(() => {
      throw new Error('Could not read browser credentials CSV')
    })
  })
  ipcMain.handle('browser-preview:credentials-import-csv', (event, value: unknown, id: unknown, ids: unknown, replace: unknown) => {
    const target = browserCredentialTarget(value)
    if (senderWindow(event) && target && isCredentialId(id) && isCredentialSelection(ids) && typeof replace === 'boolean') {
      return credentials.importCsv(target, id, ids, replace)
    }
    throw new Error('Invalid browser credential request')
  })
  ipcMain.handle('browser-preview:credentials-discard-csv', (event, value: unknown, id: unknown) => {
    const target = browserCredentialTarget(value)
    if (senderWindow(event) && target && isCredentialId(id)) credentials.discardCsv(target, id)
  })
  ipcMain.handle('browser-preview:credentials-fill', (event, owner: unknown, id: unknown) => {
    if (!isCredentialId(id) || !senderWindow(event)?.isFocused()) return false
    return active(event, owner)?.fillCredential(id) ?? false
  })
  ipcMain.handle('browser-preview:credentials-answer-offer', (event, owner: unknown, id: unknown, save: unknown) => {
    if (!isCredentialId(id) || typeof save !== 'boolean') return false
    return active(event, owner)?.answerCredentialOffer(id, save) ?? false
  })
}
