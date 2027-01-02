// 外壳布局的尺寸约束与偏好解析（纯逻辑）。
import { parseComposerHeight } from '../features/composer/composerHeight'

export const TITLEBAR_HEIGHT = 38
/** Shared by the chat header and the first row of every docked panel, so their bottom edges line up side by side. */
export const PANEL_HEADER_CLASS = 'h-10'
export const SIDEBAR_DEFAULT_WIDTH = 288
export const SIDEBAR_MIN_WIDTH = 220
export const SIDEBAR_MAX_WIDTH = 460
/** 主对话区至少保留的宽度，侧栏再宽也不能把对话挤没。 */
export const MAIN_MIN_WIDTH = 480
export const SIDE_CHAT_DEFAULT_WIDTH = 600
const SIDE_CHAT_MIN_WIDTH = 240
// 并排时主聊还要容纳两侧边距、模型选择和发送工具栏。
const MAIN_CHAT_MIN_WIDTH = 384
const SIDE_CHAT_DOCK_MIN_WIDTH = 640

export function sidePanelMaxWidth(availableWidth: number): number {
  return Math.max(0, Math.floor(availableWidth * 3 / 4))
}

export function panelWidthLayout(preferredWidth: number, minWidth: number, max: number) {
  const min = Math.min(minWidth, max)
  return { min, max, width: Math.min(max, Math.max(min, preferredWidth)) }
}

export function sideChatLayout(preferredWidth: number, availableWidth: number) {
  const docked = availableWidth >= SIDE_CHAT_DOCK_MIN_WIDTH
  const limit = sidePanelMaxWidth(availableWidth)
  const max = docked ? Math.min(limit, availableWidth - MAIN_CHAT_MIN_WIDTH) : limit
  return { docked, ...panelWidthLayout(preferredWidth, SIDE_CHAT_MIN_WIDTH, max) }
}

export type ChatWidth = 'default' | 'wide' | 'full'

export const CHAT_CONTENT_WIDTH_CLASS: Record<ChatWidth, string> = {
  default: 'max-w-3xl',
  wide: 'max-w-6xl',
  full: 'max-w-none',
}
export const SIDE_CHAT_CONTENT_PADDING_CLASS = 'px-6 @max-[28rem]:px-4'

export type LayoutPrefs = {
  sidebarWidth: number
  sidebarCollapsed: boolean
  chatWidth: ChatWidth
  /** 对话概览卡片收起为一行，主聊与终端聊天共用。 */
  turnDeliveryCollapsed: boolean
  /** 用户拖出的输入框高度，null 为随内容自动增高。主聊与终端聊天共用，侧聊单独记。 */
  composerHeight: number | null
  sideComposerHeight: number | null
}

export const DEFAULT_LAYOUT: LayoutPrefs = {
  sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
  sidebarCollapsed: false,
  chatWidth: 'default',
  turnDeliveryCollapsed: false,
  composerHeight: null,
  sideComposerHeight: null,
}

export function clampSidebarWidth(width: number, windowWidth?: number): number {
  const limit =
    windowWidth && Number.isFinite(windowWidth)
      ? Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, windowWidth - MAIN_MIN_WIDTH))
      : SIDEBAR_MAX_WIDTH
  if (!Number.isFinite(width)) return Math.min(SIDEBAR_DEFAULT_WIDTH, limit)
  return Math.round(Math.min(limit, Math.max(SIDEBAR_MIN_WIDTH, width)))
}

/** localStorage 里的旧值或损坏值都回落到默认，不让布局卡在异常状态。 */
export function parseLayoutPrefs(raw: string | null | undefined): LayoutPrefs {
  if (!raw) return { ...DEFAULT_LAYOUT }
  try {
    const value = JSON.parse(raw) as Partial<Record<keyof LayoutPrefs, unknown>>
    return {
      sidebarWidth: clampSidebarWidth(
        typeof value.sidebarWidth === 'number' ? value.sidebarWidth : SIDEBAR_DEFAULT_WIDTH,
      ),
      sidebarCollapsed: value.sidebarCollapsed === true,
      chatWidth: value.chatWidth === 'wide' || value.chatWidth === 'full' ? value.chatWidth : DEFAULT_LAYOUT.chatWidth,
      turnDeliveryCollapsed: value.turnDeliveryCollapsed === true,
      composerHeight: parseComposerHeight(value.composerHeight),
      sideComposerHeight: parseComposerHeight(value.sideComposerHeight),
    }
  } catch {
    return { ...DEFAULT_LAYOUT }
  }
}

/** 系统窗口按钮所在侧：Windows/Linux 在右，macOS 在左（红绿灯）。 */
export function windowControlsSide(platform: string | undefined): 'left' | 'right' {
  return platform === 'darwin' ? 'left' : 'right'
}
