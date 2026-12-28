import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type { StorageApi } from '../shared/storage'
import type { AppUpdatesApi } from '../shared/appUpdates'
import type { FileDownloadProgress } from '../shared/backendApi'
import type { BrowserPreviewApi, BrowserPreviewEvent } from '../shared/browserPreview'
import type { PickedConfigFile } from '../shared/configTransfer'
import type { LocalFileOpenMode, LocalFileOpenResult } from '../shared/localFileOpen'
import type { TerminalClipboardPayload, TerminalLocalFile } from '../shared/terminalClipboard'

// MessagePort 不能经 contextBridge 传对象，只能由 preload 转发到页面主世界。
ipcRenderer.on('backend-port', (event) => {
  const port = event.ports[0]
  if (port) window.postMessage('qn-backend-port', '*', [port])
})

const isSmoke = new URLSearchParams(window.location.search).get('smoke') === '1'

const browserPreview: BrowserPreviewApi = {
  open: (owner, url, options) => ipcRenderer.invoke('browser-preview:open', owner, url, options),
  credentials: {
    list: (target) => ipcRenderer.invoke('browser-preview:credentials-list', target),
    save: (target, input) => ipcRenderer.invoke('browser-preview:credentials-save', target, input),
    remove: (target, ids) => ipcRenderer.invoke('browser-preview:credentials-remove', target, ids),
    previewCsv: (target) => ipcRenderer.invoke('browser-preview:credentials-preview-csv', target),
    importCsv: (target, importId, ids, replace) => ipcRenderer.invoke('browser-preview:credentials-import-csv', target, importId, ids, replace),
    discardCsv: (target, importId) => ipcRenderer.invoke('browser-preview:credentials-discard-csv', target, importId),
    fill: (owner, id) => navigator.userActivation.isActive
      ? ipcRenderer.invoke('browser-preview:credentials-fill', owner, id)
      : Promise.resolve(false),
    answerOffer: (owner, id, save) => !save || navigator.userActivation.isActive
      ? ipcRenderer.invoke('browser-preview:credentials-answer-offer', owner, id, save)
      : Promise.resolve(false),
  },
  openDocument: (owner, html) => ipcRenderer.invoke('browser-preview:open-document', owner, html),
  setBounds: (owner, bounds) => ipcRenderer.invoke('browser-preview:bounds', owner, bounds),
  goBack: (owner) => ipcRenderer.invoke('browser-preview:back', owner),
  goForward: (owner) => ipcRenderer.invoke('browser-preview:forward', owner),
  reload: (owner) => ipcRenderer.invoke('browser-preview:reload', owner),
  zoom: (owner, action) => ipcRenderer.invoke('browser-preview:zoom', owner, action),
  setSelecting: (owner, selecting, hint) => {
    const accent = selecting ? getComputedStyle(document.documentElement).getPropertyValue('--color-qn-accent').trim() : ''
    return ipcRenderer.invoke('browser-preview:select', owner, selecting, accent, selecting ? hint ?? '' : '')
  },
  setMarkers: (owner, markers) => {
    const accent = markers.length ? getComputedStyle(document.documentElement).getPropertyValue('--color-qn-accent').trim() : ''
    return ipcRenderer.invoke('browser-preview:markers', owner, markers, accent)
  },
  close: (owner) => ipcRenderer.invoke('browser-preview:close', owner),
  onEvent: (listener) => {
    const report = (_event: IpcRendererEvent, payload: BrowserPreviewEvent) => listener(payload)
    ipcRenderer.on('browser-preview:event', report)
    return () => { ipcRenderer.removeListener('browser-preview:event', report) }
  },
}

contextBridge.exposeInMainWorld('qn', {
  browserPreview,
  paste: async (): Promise<void> => {
    if (!navigator.userActivation.isActive) throw new Error('Paste requires user activation')
    return ipcRenderer.invoke('edit:paste')
  },
  readTerminalClipboard: async (): Promise<string> => {
    // 只在点击或按键产生的用户激活期间读取系统剪贴板。
    if (!navigator.userActivation.isActive) throw new Error('Terminal paste requires user activation')
    return ipcRenderer.invoke('terminal:readClipboard')
  },
  readTerminalClipboardPayload: async (): Promise<TerminalClipboardPayload> => {
    if (!navigator.userActivation.isActive) throw new Error('Terminal paste requires user activation')
    return ipcRenderer.invoke('terminal:readClipboardPayload')
  },
  readTerminalLocalFile: (path: string): Promise<TerminalLocalFile> => ipcRenderer.invoke('terminal:readLocalFile', path),
  saveTerminalText: (name: string, text: string): Promise<boolean> => ipcRenderer.invoke('terminal:saveText', name, text),
  openExternalLink: (href: string): Promise<boolean> => ipcRenderer.invoke('link:openExternal', href),
  openLocalPath: (path: string, mode: LocalFileOpenMode): Promise<LocalFileOpenResult> =>
    ipcRenderer.invoke('file:openLocal', path, mode),
  openFile: (kind?: 'sshKey' | 'plugin'): Promise<string | null> =>
    ipcRenderer.invoke('dialog:openFile', kind ?? 'sshKey'),
  saveConfigFile: (name: string, text: string): Promise<boolean> => ipcRenderer.invoke('config:saveFile', name, text),
  openConfigFile: (): Promise<PickedConfigFile | null> => ipcRenderer.invoke('config:openFile'),
  downloadFile: async (targetId: string, root: string, path: string, openAfterDownload = false,
    onProgress?: (progress: FileDownloadProgress) => void): Promise<boolean> => {
    if (!onProgress) return ipcRenderer.invoke('file:download', targetId, root, path, openAfterDownload)
    const id = crypto.getRandomValues(new Uint32Array(4)).join('-')
    const report = (_event: IpcRendererEvent, requestId: string, progress: FileDownloadProgress) => {
      if (requestId === id) onProgress(progress)
    }
    ipcRenderer.on('file:download-progress', report)
    try {
      return await ipcRenderer.invoke('file:download', targetId, root, path, openAfterDownload, id)
    } finally {
      ipcRenderer.removeListener('file:download-progress', report)
    }
  },
  version: (): Promise<string> => ipcRenderer.invoke('app:version'),
  storage: {
    inspect: () => ipcRenderer.invoke('storage:inspect'),
    save: (policy) => ipcRenderer.invoke('storage:save', policy),
    clean: () => ipcRenderer.invoke('storage:clean'),
  } satisfies StorageApi,
  updates: {
    betaDefault: () => ipcRenderer.invoke('updates:beta-default'),
    check: (allowBeta) => ipcRenderer.invoke('updates:check', allowBeta),
    download: async (version, source, onProgress) => {
      const report = (_event: IpcRendererEvent, progress: Parameters<typeof onProgress>[0]) => onProgress(progress)
      ipcRenderer.on('updates:progress', report)
      try {
        return await ipcRenderer.invoke('updates:download', version, source)
      } finally {
        ipcRenderer.removeListener('updates:progress', report)
      }
    },
    install: async (version, onProgress) => {
      const report = (_event: IpcRendererEvent, stage: Parameters<typeof onProgress>[0]) => onProgress(stage)
      ipcRenderer.on('updates:install-stage', report)
      try {
        return await ipcRenderer.invoke('updates:install', version)
      } finally {
        ipcRenderer.removeListener('updates:install-stage', report)
      }
    },
  } satisfies AppUpdatesApi,
  smokeDone: (): void => ipcRenderer.send('app:smokeDone'),
  requestPort: (): void => ipcRenderer.send('backend-port-request'),
  setTheme: (theme: string, scrim: number): void => ipcRenderer.send('app:setTheme', theme, scrim),
  setLocale: (locale: 'zh' | 'en'): void => ipcRenderer.send('app:setLocale', locale),
  showChatNotification: (body: string, title?: string, link?: string): void => ipcRenderer.send('chat:notify', body, title, link),
  setChatBadge: (count: number, overlay?: string): void => ipcRenderer.send('chat:badge', count, overlay),
  onChatNotificationClick: (listener: (link: string) => void): void => {
    ipcRenderer.on('chat:notification-click', (_event, link: string) => listener(link))
  },
  setKeepAwake: (active: boolean): void => ipcRenderer.send('power:setKeepAwake', active),
  isSmoke,
  // 自绘标题栏需要按平台给系统窗口按钮留位（Windows 在右、macOS 在左）。
  platform: process.platform,
  // 粘贴/拖入的文件在本机的真实路径（沙箱下 File.path 已移除，只能经 webUtils 取）；剪贴板图片等无路径时返回空串。
  pathForFile: (file: File): string => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },
})
