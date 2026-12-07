/// <reference types="vite/client" />

import type { FileDownloadProgress } from '../../shared/backendApi'
import type { BrowserPreviewApi } from '../../shared/browserPreview'
import type { AppUpdatesApi } from '../../shared/appUpdates'
import type { TerminalClipboardPayload, TerminalLocalFile } from '../../shared/terminalClipboard'

declare global {
  interface Window {
    qn: {
      browserPreview?: BrowserPreviewApi
      readTerminalClipboard(): Promise<string>
      readTerminalClipboardPayload?(): Promise<TerminalClipboardPayload>
      readTerminalLocalFile?(path: string): Promise<TerminalLocalFile>
      saveTerminalText?(name: string, text: string): Promise<boolean>
      openExternalLink(href: string): Promise<boolean>
      openFile(kind?: 'sshKey' | 'legacyDb' | 'plugin'): Promise<string | null>
      downloadFile(targetId: string, root: string, path: string, openAfterDownload?: boolean,
        onProgress?: (progress: FileDownloadProgress) => void): Promise<boolean>
      version(): Promise<string>
      updates?: AppUpdatesApi
      smokeDone(): void
      requestPort(): void
      isSmoke: boolean
      platform: string
      pathForFile?: (file: File) => string
      /** 让主进程把系统窗口按钮（titleBarOverlay）和窗口底色切到对应主题 */
      setTheme?: (theme: 'dark' | 'gray' | 'light') => void
      setLocale?: (locale: 'zh' | 'en') => void
    }
  }
}
