/// <reference types="vite/client" />

import type { FileDownloadProgress } from '../../shared/backendApi'
import type { BrowserPreviewApi } from '../../shared/browserPreview'
import type { PickedConfigFile } from '../../shared/configTransfer'
import type { LocalFileOpenMode, LocalFileOpenResult } from '../../shared/localFileOpen'
import type { AppUpdatesApi } from '../../shared/appUpdates'
import type { TerminalClipboardPayload, TerminalLocalFile } from '../../shared/terminalClipboard'

declare global {
  interface Window {
    qn: {
      /** 仅浏览器工作台提供，值为所连电脑的信息。 */
      web?: { desktopName: string }
      browserPreview?: BrowserPreviewApi
      /** 在当前焦点处粘贴系统剪贴板，等同按下 Ctrl+V。 */
      paste?(): Promise<void>
      readTerminalClipboard(): Promise<string>
      readTerminalClipboardPayload?(): Promise<TerminalClipboardPayload>
      readTerminalLocalFile?(path: string): Promise<TerminalLocalFile>
      saveTerminalText?(name: string, text: string): Promise<boolean>
      openExternalLink(href: string): Promise<boolean>
      /** 本机文件用默认程序打开或在文件管理器中显示；仅用于本机目标。 */
      openLocalPath?(path: string, mode: LocalFileOpenMode): Promise<LocalFileOpenResult>
      openFile(kind?: 'sshKey' | 'plugin'): Promise<string | null>
      /** 经系统对话框保存或读取配置文件；取消时分别返回 false 和 null。 */
      saveConfigFile?(name: string, text: string): Promise<boolean>
      openConfigFile?(): Promise<PickedConfigFile | null>
      downloadFile(targetId: string, root: string, path: string, openAfterDownload?: boolean,
        onProgress?: (progress: FileDownloadProgress) => void): Promise<boolean>
      version(): Promise<string>
      updates?: AppUpdatesApi
      storage?: import('../../shared/storage').StorageApi
      /** title 为对话标题，缺省时显示应用名；link 为对话位置，点击通知时原样交回。 */
      showChatNotification(body: string, title?: string, link?: string): void
      setChatBadge?(count: number, overlay?: string): void
      onChatNotificationClick?(listener: (link: string) => void): void
      smokeDone(): void
      requestPort(): void
      isSmoke: boolean
      platform: string
      pathForFile?: (file: File) => string
      /** 让主进程把系统窗口按钮（titleBarOverlay）和窗口底色切到对应主题；scrim 是当前弹窗遮罩的不透明度（0 到 1），窗口按钮随之压暗 */
      setTheme?: (theme: 'dark' | 'gray' | 'light', scrim: number) => void
      setLocale?: (locale: 'zh' | 'en') => void
      /**
       * 阻止系统休眠（主进程 powerSaveBlocker 'prevent-app-suspension'）。
       * 约定：有对话轮次在跑或 Agent 终端在工作、且用户设置开启时传 true，否则传 false；
       * 活跃期间每 2 分钟重发一次 true 续租，主进程 10 分钟没收到 true 就自动释放；
       * 窗口关闭、renderer 崩溃或重载、退出时主进程也会释放。去抖由 renderer 自己做。
       */
      setKeepAwake?: (active: boolean) => void
    }
  }
}
