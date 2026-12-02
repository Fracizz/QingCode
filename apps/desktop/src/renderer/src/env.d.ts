/// <reference types="vite/client" />

import type { FileDownloadProgress } from '../../shared/backendApi'
import type { BrowserPreviewApi } from '../../shared/browserPreview'
import type { AppUpdate, UpdateProgress, UpdateSource } from '../../../../../packages/protocol/src/appUpdates'

declare global {
  interface Window {
    qn: {
      browserPreview?: BrowserPreviewApi
      readTerminalClipboard(): Promise<string>
      openExternalLink(href: string): Promise<boolean>
      openFile(kind?: 'sshKey' | 'legacyDb' | 'plugin'): Promise<string | null>
      downloadFile(targetId: string, root: string, path: string, openAfterDownload?: boolean,
        onProgress?: (progress: FileDownloadProgress) => void): Promise<boolean>
      version(): Promise<string>
      updates?: {
        check(refresh?: boolean): Promise<AppUpdate | null>
        download(version: string, source: UpdateSource, onProgress: (progress: UpdateProgress) => void): Promise<boolean>
        install(version: string): Promise<boolean>
      }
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
