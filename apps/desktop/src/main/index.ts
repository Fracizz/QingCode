import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  MessageChannelMain,
  nativeImage,
  nativeTheme,
  Notification,
  shell,
  Tray,
  utilityProcess,
} from 'electron'
import { addEnglishMessages, resolveLocale, setLocale, t } from '@qn/protocol'
import nodeMessages from '../../../../packages/codex-client/src/i18n/node.en'
import { isWebLink } from '../../../../packages/codex-client/src/externalLinks'
import { resolvePaths } from '../../../../packages/server/src/paths'
import { DAY_MS } from '../../../../packages/server/src/storagePolicy'
import { createStorage } from './storage'
import { registerAppUpdates } from './appUpdates'
import { registerBrowserPreviewIpc } from './browserPreview'
import { registerAppMetricsHandler } from './appMetrics'
import { registerMobilePreview } from './mobilePreview'
import { registerConfigFile } from './configFile'
import { registerSecretHandlers } from './secrets'
import { registerTerminalClipboard } from './terminalClipboard'
import { registerLocalFileOpen } from './localFileOpen'
import { createCrashLog, createPowerControl, installRendererRecovery, registerChildProcessLogging } from './reliability'
import { BackendRestartThrottle } from './restartGuard'
import { dimColor, parseScrim } from './windowChrome'
import { setTaskbarOverlay } from './taskbarOverlay'

addEnglishMessages(nodeMessages)

const smoke = process.argv.includes('--smoke')
const isDev = !app.isPackaged
if (process.platform === 'win32' && !isDev) {
  app.setAppUserModelId('com.qingcode.app')
}
// Electron 默认按产品名选择目录。改显示名后继续读取原有配置、会话和浏览器存储。
if (!app.commandLine.hasSwitch('user-data-dir')) {
  const userData = join(app.getPath('appData'), 'QingCode Next')
  mkdirSync(userData, { recursive: true })
  app.setPath('userData', userData)
  app.setPath('sessionData', userData)
}
const appRoot = app.getAppPath()
const preloadDirectory = join(appRoot, 'out', 'preload')
const preloadPath = join(preloadDirectory, 'index.cjs')
const backendPath = join(appRoot, 'out', 'main', 'backend.js')
const rendererHtml = join(appRoot, 'out', 'renderer', 'index.html')
// 打包后 resourcesPath 下由 electron-builder 放 server/，开发时直接用仓库内 resources/。
const resourcesPath = isDev ? join(appRoot, 'resources') : process.resourcesPath

type BackendChild = ReturnType<typeof utilityProcess.fork>

let win: BrowserWindow | null = null
let child: BackendChild | null = null
let childSpawned = false
let rendererPort: Electron.MessagePortMain | null = null
let pendingBackendPort: Electron.MessagePortMain | null = null
let windowReady = false
let shuttingDown = false
let smokeTimer: NodeJS.Timeout | null = null
let restartTimer: NodeJS.Timeout | null = null
const backendRestartThrottle = new BackendRestartThrottle()
// 崩溃记录与防休眠在 app ready 后（userData 路径确定后）创建。
let crashLog: ReturnType<typeof createCrashLog> | null = null
let keepAwake: ReturnType<typeof createPowerControl>['keepAwake'] | null = null
let tray: Tray | null = null
let trayHintShown = false

function deliverPort(): void {
  if (!windowReady || !rendererPort || !win || win.isDestroyed()) return
  const port = rendererPort
  rendererPort = null
  win.webContents.postMessage('backend-port', null, [port])
}

// 每次调用都建一对全新的 port：窗口重载、backend 重启、渲染进程补要 port 都会走这里。
function createChannel(): void {
  const { port1, port2 } = new MessageChannelMain()
  if (rendererPort) {
    try {
      rendererPort.close()
    } catch {
      // port 可能已随窗口销毁而关闭。
    }
  }
  rendererPort = port2
  if (child && childSpawned) {
    child.postMessage({ type: 'port' }, [port1])
  } else {
    if (pendingBackendPort) pendingBackendPort.close()
    pendingBackendPort = port1
  }
  deliverPort()
}

function startBackend(): void {
  if (shuttingDown) return
  const forked = utilityProcess.fork(backendPath, [], {
    serviceName: 'qingcode-next-backend',
    env: {
      ...process.env,
      QN_USER_DATA: app.getPath('userData'),
      QN_RESOURCES_PATH: resourcesPath,
      QN_MOBILE_WEB_ROOT: join(appRoot, 'out', 'main', 'mobile-web'),
      QN_WORKBENCH_ROOT: join(appRoot, 'out', 'renderer'),
      QN_ELECTRON_PATH: process.execPath,
      QN_APP_VERSION: app.getVersion(),
    },
  })
  child = forked
  childSpawned = false
  registerSecretHandlers(forked)
  registerAppMetricsHandler(forked)
  registerMobilePreview(forked)

  forked.on('spawn', () => {
    childSpawned = true
    if (pendingBackendPort) {
      const port = pendingBackendPort
      pendingBackendPort = null
      forked.postMessage({ type: 'port' }, [port])
    }
  })
  forked.on('exit', (code) => {
    if (child === forked) {
      child = null
      childSpawned = false
    }
    if (shuttingDown) return
    // 60 秒内最多快速重启 5 次，超出后退避 30 秒再试，避免 backend 启动即崩时空转。
    const decision = backendRestartThrottle.decide()
    crashLog?.record({ type: 'backend', reason: 'exit', exitCode: code, action: decision.throttled ? 'backoff' : 'restart' })
    if (restartTimer) clearTimeout(restartTimer)
    restartTimer = setTimeout(() => {
      restartTimer = null
      startBackend()
      if (windowReady) createChannel()
    }, decision.delayMs)
  })
}

function isAllowedNavigation(url: string): boolean {
  const current = win?.webContents.getURL() ?? ''
  if (url === current) return true
  try {
    const nextUrl = new URL(url)
    const currentUrl = new URL(current)
    return (
      nextUrl.protocol === currentUrl.protocol &&
      nextUrl.host === currentUrl.host &&
      nextUrl.pathname === currentUrl.pathname
    )
  } catch {
    return false
  }
}

// 与渲染进程 styles.css 的 --color-qn-chrome / 标题栏高度保持一致，否则系统窗口按钮与自绘标题栏会出现色差或错位。
const CHROME_COLOR = '#101010'
const CHROME_SYMBOL = '#a1a1aa'
// 与 styles.css 各主题的 --color-qn-chrome 保持一致，系统窗口按钮区才不会出现色块。
const THEME_CHROME: Record<string, { color: string; symbolColor: string }> = {
  dark: { color: CHROME_COLOR, symbolColor: CHROME_SYMBOL },
  gray: { color: '#222222', symbolColor: '#a6a6a6' },
  light: { color: '#f5f5f7', symbolColor: '#4a4a4a' },
}
const TITLEBAR_HEIGHT = 38

// 去掉系统菜单后，开发态仍需要刷新与 DevTools 快捷键。
function installDevShortcuts(window: BrowserWindow): void {
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    const key = input.key.toLowerCase()
    if (key === 'f12' || (input.control && input.shift && key === 'i')) {
      window.webContents.toggleDevTools()
      event.preventDefault()
    } else if ((input.control && key === 'r') || key === 'f5') {
      window.webContents.reload()
      event.preventDefault()
    }
  })
}

function createWindow(): void {
  const isMac = process.platform === 'darwin'
  // 进场页固定深色，Windows 窗口按钮的原生悬停底色也从深色主题起步。
  if (process.platform === 'win32') nativeTheme.themeSource = 'dark'
  const window = new BrowserWindow({
    title: 'QingCode',
    // Windows 开发预览按内容视口对齐 1080p，避免窗口边框占用预览尺寸。
    ...(isDev && process.platform === 'win32'
      ? { width: 1920, height: 1080, useContentSize: true }
      : { width: 1280, height: 800 }),
    minWidth: 900,
    minHeight: 600,
    // 先隐藏，等进场页首帧绘制完成再显示，避免白屏闪烁。
    show: false,
    backgroundColor: CHROME_COLOR,
    // 隐藏系统标题栏但保留系统窗口按钮（Windows 11 悬停最大化按钮仍有贴靠布局）。
    titleBarStyle: 'hidden',
    ...(isMac
      ? { trafficLightPosition: { x: 14, y: 12 } }
      : { titleBarOverlay: { color: CHROME_COLOR, symbolColor: CHROME_SYMBOL, height: TITLEBAR_HEIGHT } }),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  })
  win = window
  window.once('ready-to-show', () => window.show())
  // ready-to-show 偶尔不触发（渲染进程崩溃等），兜底显示窗口。
  setTimeout(() => {
    if (!window.isDestroyed() && !window.isVisible()) window.show()
  }, 3000)
  if (isDev) installDevShortcuts(window)
  if (crashLog) installRendererRecovery(window, crashLog, () => shuttingDown)

  window.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    // 文件预览会加载子框架，后端端口仍属于应用主文档。
    if (isMainFrame && !isSameDocument) {
      windowReady = false
      setChatBadge(window, 0)
      // 主文档重载后 renderer 状态已重置，防休眠由新页面按需重新申请。
      keepAwake?.release()
    }
  })
  window.webContents.on('render-process-gone', () => {
    keepAwake?.release()
    setChatBadge(window, 0)
  })
  window.webContents.on('did-finish-load', () => {
    windowReady = true
    createChannel()
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigation(url)) event.preventDefault()
  })
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebLink(url)) void shell.openExternal(url).catch(() => {})
    return { action: 'deny' }
  })
  // 关闭按钮默认只隐藏到托盘，后台会话和手机网关继续运行；真正退出走托盘菜单。
  window.on('close', (event) => {
    if (shuttingDown || smoke || !tray) return
    event.preventDefault()
    window.hide()
    if (!trayHintShown && process.platform === 'win32') {
      trayHintShown = true
      tray.displayBalloon({ title: t('QingCode 仍在后台运行'), content: t('可从托盘菜单打开、重启或退出。'), iconType: 'info' })
    }
  })
  window.on('closed', () => {
    if (win === window && process.platform !== 'win32') setChatBadge(window, 0)
    if (win === window) win = null
    windowReady = false
    keepAwake?.release()
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (isDev && devUrl) {
    const separator = devUrl.includes('?') ? '&' : '?'
    void window.loadURL(smoke ? `${devUrl}${separator}smoke=1` : devUrl)
  } else {
    void window.loadFile(rendererHtml, smoke ? { query: { smoke: '1' } } : undefined)
  }
}

function showWindow(): void {
  if (!win || win.isDestroyed()) {
    createWindow()
    return
  }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function createTray(): void {
  // 开发时渲染进程走 dev server，图标取源码 public；打包后 public 已复制到 out/renderer。
  const iconPath = isDev ? join(appRoot, 'src', 'renderer', 'public', 'icon.png') : join(appRoot, 'out', 'renderer', 'icon.png')
  const icon = nativeImage.createFromPath(iconPath)
  tray = new Tray(icon.isEmpty() ? icon : icon.resize({ width: 16, height: 16 }))
  tray.setToolTip('QingCode')
  updateTrayMenu()
  tray.on('click', showWindow)
  tray.on('double-click', showWindow)
}

function updateTrayMenu(): void {
  tray?.setContextMenu(Menu.buildFromTemplate([
    { label: t('显示主窗口'), click: showWindow },
    { type: 'separator' },
    {
      label: t('重启'),
      click: () => {
        if (shuttingDown) return
        app.relaunch()
        app.quit()
      },
    },
    { label: t('退出'), click: () => app.quit() },
  ]))
}

/** 保留最近的通知对象：被回收后，从通知中心点击不再触发事件。 */
const chatNotifications = new Set<Notification>()
const MAX_CHAT_NOTIFICATIONS = 50

function setChatBadge(window: BrowserWindow, count: number, overlay?: string): void {
  try {
    if (process.platform !== 'win32') {
      app.setBadgeCount(count)
      return
    }
    if (window.isDestroyed()) return
    const icon = count && overlay ? nativeImage.createFromDataURL(overlay) : null
    setTaskbarOverlay(window, icon, icon ? t('{count} 个对话未读或待处理', { count }) : '')
  } catch {
    // 不支持角标的桌面环境仍可独立使用系统通知。
  }
}

function registerIpc(): void {
  const updateInUse = registerAppUpdates(() => win?.webContents, smoke)
  const storage = createStorage(app.getPath('userData'), resolvePaths().stateDir, updateInUse)
  for (const method of ['inspect', 'save', 'clean'] as const) {
    ipcMain.handle('storage:' + method, (event, policy) => {
      if (!win || event.senderFrame !== win.webContents.mainFrame) throw new Error('Invalid storage request')
      return method === 'save' ? storage.save(policy) : storage[method]()
    })
  }
  if (!smoke) {
    const maintain = () => { void storage.maintain().catch(() => console.warn('Storage maintenance failed')) }
    maintain()
    const timer = setInterval(maintain, DAY_MS)
    timer.unref()
    app.once('will-quit', () => clearInterval(timer))
  }
  registerBrowserPreviewIpc(() => win, preloadDirectory)
  registerTerminalClipboard(() => win)
  registerLocalFileOpen(() => win)
  registerConfigFile(() => win)
  ipcMain.on('chat:badge', (event, count: unknown, overlay: unknown) => {
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame ||
      typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > 0x7fffffff) return
    if (overlay !== undefined && (typeof overlay !== 'string' || overlay.length > 8192 || !overlay.startsWith('data:image/png;base64,'))) return
    setChatBadge(win, count, overlay)
  })
  ipcMain.on('chat:notify', (event, body: unknown, title: unknown, link: unknown) => {
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame ||
      typeof body !== 'string' || !body || body.length > 160 || !Notification.isSupported()) return
    try {
      const notification = new Notification({
        title: typeof title === 'string' && title && title.length <= 160 ? title : 'QingCode', body,
      })
      chatNotifications.add(notification)
      if (chatNotifications.size > MAX_CHAT_NOTIFICATIONS) chatNotifications.delete(chatNotifications.values().next().value!)
      notification.once('click', () => {
        chatNotifications.delete(notification)
        const opened = win
        showWindow()
        // 位置信息由界面生成并解析，这里原样交回。窗口已重建时只显示窗口。
        if (opened && opened === win && typeof link === 'string' && link.length <= 4096) opened.webContents.send('chat:notification-click', link)
      })
      notification.show()
    } catch {
      // 系统通知不可用时不影响对话。
    }
  })
  // 防休眠：renderer 在有对话轮次或 Agent 终端工作期间发 true（每 2 分钟重发），否则发 false；
  // 主进程只负责持有/释放，10 分钟没收到 true 自动释放。
  ipcMain.on('power:setKeepAwake', (event, active: unknown) => {
    if (typeof active !== 'boolean' || !win || event.sender !== win.webContents) return
    keepAwake?.set(active)
  })
  // Electron 45 的 clipboard.readText() 返回 Promise；ipcMain.handle 会等待它。
  ipcMain.handle('terminal:readClipboard', async (event): Promise<string> => {
    const frame = event.senderFrame
    if (!win?.isFocused() || !frame || event.sender !== win.webContents || frame !== win.webContents.mainFrame) {
      throw new Error('Invalid terminal clipboard request')
    }
    return await clipboard.readText()
  })
  // 编辑菜单的「粘贴」：在当前焦点处派发真实的 paste 事件，图片和文件也走输入框原有处理。
  ipcMain.handle('edit:paste', (event) => {
    const frame = event.senderFrame
    if (!win?.isFocused() || !frame || event.sender !== win.webContents || frame !== win.webContents.mainFrame) {
      throw new Error('Invalid paste request')
    }
    win.webContents.paste()
  })
  ipcMain.handle('link:openExternal', async (event, href: unknown) => {
    const frame = event.senderFrame
    if (!win || !frame || event.sender !== win.webContents || frame !== win.webContents.mainFrame ||
      typeof href !== 'string' || !isWebLink(href)) return false
    try {
      await shell.openExternal(href)
      return true
    } catch {
      return false
    }
  })
  // 渲染进程持有语言偏好，加载时同步过来，原生对话框与托盘跟随界面语言。
  ipcMain.on('app:setLocale', (_event, locale: unknown) => {
    if (locale !== 'zh' && locale !== 'en') return
    setLocale(locale)
    updateTrayMenu()
  })
  // kind 只接受预设值，渲染进程不能传任意过滤器/标题。
  ipcMain.handle('dialog:openFile', async (_event, kind: unknown) => {
    const preset =
      kind === 'plugin'
        ? { title: t('选择离线插件包'), filters: [{ name: t('QingCode 插件包'), extensions: ['qnplugin'] }] }
        : { title: t('选择 SSH 私钥文件'), filters: [{ name: t('私钥文件'), extensions: ['pem', 'key', 'ppk'] }] }
    const result = await dialog.showOpenDialog({
      title: preset.title,
      properties: ['openFile'],
      filters: [...preset.filters, { name: t('所有文件'), extensions: ['*'] }],
    })
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })
  const downloading = new Set<string>()
  ipcMain.handle('file:download', async (event, targetId: string, root: string, path: string, openAfterDownload: unknown = false, requestId?: unknown) => {
    const frame = event.senderFrame
    if (!win || !frame || event.sender !== win.webContents || frame !== win.webContents.mainFrame ||
      typeof targetId !== 'string' || typeof root !== 'string' || typeof path !== 'string' ||
      typeof openAfterDownload !== 'boolean' ||
      (requestId !== undefined && (typeof requestId !== 'string' || requestId.length > 43))) throw new Error('下载请求无效')
    const parts = path.split('/')
    if (parts.some((part) => !part || part === '.' || part === '..' || /[:\\\x00-\x1f]/.test(part))) throw new Error('项目文件路径无效')
    const name = parts[parts.length - 1]!
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: openAfterDownload ? t('下载并打开') : t('下载到本机'),
      defaultPath: join(app.getPath('downloads'), name),
    })
    if (canceled || !filePath) return false
    const backend = child
    if (!backend || !childSpawned) throw new Error('后台服务未连接')
    const destinationKey = process.platform === 'win32' ? filePath.toLowerCase() : filePath
    if (downloading.has(destinationKey)) throw new Error('已有下载正在使用此保存路径')
    downloading.add(destinationKey)
    try {
      const { port1, port2 } = new MessageChannelMain()
      await new Promise<void>((resolve, reject) => {
        port1.once('close', () => reject(new Error('下载连接已中断')))
        port1.on('message', ({ data }) => {
          if (data?.progress) {
            if (requestId !== undefined && !event.sender.isDestroyed() && !frame.detached) {
              frame.send('file:download-progress', requestId, data.progress)
            }
            return
          }
          if (data?.ok === true) resolve()
          else reject(new Error(data?.message || '下载失败'))
          port1.close()
        })
        port1.start()
        try {
          backend.postMessage({ type: 'download', targetId, root, path, destination: filePath }, [port2])
        } catch (error) {
          reject(error)
          port1.close()
          port2.close()
        }
      })
      if (openAfterDownload) {
        const error = await shell.openPath(filePath).catch((cause: unknown) =>
          cause instanceof Error ? cause.message : '系统打开文件失败',
        )
        if (error) throw new Error(`文件已下载，但无法打开：${error}`)
      }
      return true
    } finally {
      downloading.delete(destinationKey)
    }
  })
  ipcMain.handle('app:version', () => app.getVersion())
  ipcMain.on('app:setTheme', (event, theme: unknown, scrimValue: unknown) => {
    const chrome = typeof theme === 'string' && Object.hasOwn(THEME_CHROME, theme) ? THEME_CHROME[theme] : undefined
    const target = BrowserWindow.fromWebContents(event.sender)
    if (!chrome || !target || target.isDestroyed()) return
    // Electron 根据原生主题绘制最小化、最大化和还原按钮的悬停底色。
    if (process.platform === 'win32') nativeTheme.themeSource = theme === 'light' ? 'light' : 'dark'
    target.setBackgroundColor(chrome.color)
    if (process.platform === 'darwin') return
    // 系统窗口按钮画在网页之上，弹窗遮罩盖不住，按遮罩的不透明度同步压暗。
    const scrim = parseScrim(scrimValue)
    target.setTitleBarOverlay({
      color: dimColor(chrome.color, scrim),
      symbolColor: dimColor(chrome.symbolColor, scrim),
      height: TITLEBAR_HEIGHT,
    })
  })
  ipcMain.on('app:smokeDone', () => {
    if (!smoke) return
    if (smokeTimer) clearTimeout(smokeTimer)
    app.exit(0)
  })
  // 渲染进程若错过了 did-finish-load 时的 port，主动补要一次。
  ipcMain.on('backend-port-request', () => createChannel())
}

app.on('before-quit', () => {
  shuttingDown = true
  keepAwake?.release()
  if (restartTimer) clearTimeout(restartTimer)
  tray?.destroy()
  tray = null
})

if (!app.requestSingleInstanceLock()) {
  // 已有实例时不抢窗口；smoke 必须以失败退出，避免误判。
  if (smoke) app.exit(1)
  else app.quit()
} else {
  // 窗口可能已隐藏到托盘，再次启动时需要重新显示。
  app.on('second-instance', () => showWindow())
  void app.whenReady().then(() => {
    setLocale(resolveLocale('system', app.getPreferredSystemLanguages()))
    // 自绘标题栏，不要系统菜单栏（Alt 也不会唤出）；复制粘贴等编辑快捷键由 Chromium 原生处理。
    // macOS 的 Cmd+C/V/Q 依赖应用菜单，只在其他平台去掉。
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null)
    crashLog = createCrashLog()
    registerChildProcessLogging(crashLog)
    const power = createPowerControl({
      // 休眠期间 TCP 多半已失效，通知 backend 立即检查并重连，而不是等心跳超时。
      onResume: () => {
        if (child && childSpawned) child.postMessage({ type: 'resume' })
      },
    })
    keepAwake = power.keepAwake
    power.registerResume()
    registerIpc()
    startBackend()
    if (!smoke) createTray()
    createWindow()
    if (smoke) {
      smokeTimer = setTimeout(() => app.exit(1), 30_000)
    }
    app.on('activate', () => showWindow())
  })
}

app.on('window-all-closed', () => {
  if (!smoke && process.platform !== 'darwin') app.quit()
})
