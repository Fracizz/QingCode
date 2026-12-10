// 终端文件链接的手势与操作（借鉴 orca）：单击弹出操作卡片，Ctrl/⌘+单击在应用内打开，
// Shift+Ctrl/⌘+单击交给运行 QingCode 的电脑上的默认程序。纯逻辑，界面与 I/O 在调用方。
import { isHtmlPath, type FileLocation } from '@qn/codex-client'

/** menu：弹出操作卡片；open：在应用内打开；system：用默认程序打开。 */
export type TerminalFileLinkGesture = 'menu' | 'open' | 'system'

/** 指针按下到抬起移动超过该距离视为拖选，不弹卡片。 */
const CLICK_SLOP_PX = 4

export function terminalFileLinkGesture(
  event: Pick<MouseEvent, 'button' | 'altKey' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'clientX' | 'clientY'>,
  isMac: boolean,
  pointerDown?: { x: number; y: number } | null,
): TerminalFileLinkGesture | null {
  if (event.button !== 0 || event.altKey) return null
  const modifier = isMac ? event.metaKey : event.ctrlKey
  if (modifier) return event.shiftKey ? 'system' : 'open'
  if (event.shiftKey || event.ctrlKey || event.metaKey) return null
  if (pointerDown && Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y) > CLICK_SLOP_PX) return null
  return 'menu'
}

/**
 * open：在文件查看面板打开；preview：HTML 在文件面板预览；run：交给网页预览运行脚本；
 * system：本机目标用默认程序打开；download：远程目标先下载到本机再打开；reveal：本机目标在文件管理器中显示。
 */
export type TerminalFileLinkAction = 'open' | 'preview' | 'run' | 'system' | 'download' | 'reveal'

export type TerminalFileLinkActionContext = {
  /** 终端运行在本机（文件就在运行 QingCode 的电脑上） */
  local: boolean
  /** 当前客户端提供网页预览 */
  browserPreview: boolean
}

/** 带行号的 HTML 链接按源码打开，与对话里的文件链接一致。 */
export function isHtmlPreviewLink(location: FileLocation): boolean {
  return isHtmlPath(location.path) && location.line === undefined
}

/** Shift+Ctrl/⌘+单击对应的操作：本机直接打开，远程需先下载。 */
export function systemFileLinkAction(local: boolean): 'system' | 'download' {
  return local ? 'system' : 'download'
}

/** 卡片里的操作，首项与 Ctrl/⌘+单击一致，次项与 Shift+Ctrl/⌘+单击一致。 */
export function terminalFileLinkActions(location: FileLocation, context: TerminalFileLinkActionContext): TerminalFileLinkAction[] {
  const html = isHtmlPreviewLink(location)
  return [
    html ? 'preview' : 'open',
    systemFileLinkAction(context.local),
    ...(html && context.browserPreview ? ['run' as const] : []),
    ...(context.local ? ['reveal' as const] : []),
  ]
}
