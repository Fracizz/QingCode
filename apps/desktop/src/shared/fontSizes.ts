// 默认值按 1920×1080、100% 缩放调校。
export const DEFAULT_FONT_SIZES = {
  uiFontSize: 14,
  chatFontSize: 15,
  composerFontSize: 15,
  editorFontSize: 13,
  terminalFontSize: 14,
  sidebarFontSize: 14,
  projectFontSize: 14,
  sessionFontSize: 14,
} as const

export type FontSizeKey = keyof typeof DEFAULT_FONT_SIZES

const FONT_SIZES = [10, 11, 12, 12.5, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24] as const
// 通用界面有固定高度的按钮和菜单，使用更窄的档位。
const UI_FONT_SIZES = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20] as const

/** 默认字号每调整一次加 1；设置文件里旧版本的"旧默认值"会被换成新默认值。 */
export const FONT_SIZES_VERSION = 3

// 各旧版本中后来改过的默认值。保存任意设置都会把完整 general 落盘，旧默认值因此被固化进文件，不迁移就永远看不到新默认。
const VERSION_1_DEFAULTS: Partial<Record<FontSizeKey, number>> = {
  chatFontSize: 14,
  composerFontSize: 14,
  editorFontSize: 12.5,
  terminalFontSize: 13,
  // 侧栏三项在版本 1 之后才加入，迁移按它们最初的默认值处理。
  sidebarFontSize: 14,
  projectFontSize: 14,
  sessionFontSize: 13,
}
const VERSION_2_DEFAULTS: Partial<Record<FontSizeKey, number>> = { sidebarFontSize: 15, projectFontSize: 15 }

export function fontSizeOptions(key: FontSizeKey): readonly number[] {
  return key === 'uiFontSize' ? UI_FONT_SIZES : FONT_SIZES
}

export function isFontSize(key: FontSizeKey, value: unknown): value is number {
  return fontSizeOptions(key).some((size) => size === value)
}

export function sanitizeFontSizes(general: Record<string, unknown>): Partial<Record<FontSizeKey, number>> {
  const sizes: Partial<Record<FontSizeKey, number>> = {}
  for (const key of Object.keys(DEFAULT_FONT_SIZES) as FontSizeKey[]) {
    const value = general[key]
    if (isFontSize(key, value)) sizes[key] = value
  }
  return sizes
}

/**
 * 从已保存的 general 还原完整字号设置。
 * 旧版本文件里等于旧默认值的项视为"没改过"，跟随新默认；用户主动选过的其他值原样保留。
 * 代价是当初特意选了旧默认值的人也会被升级一次，可接受。
 */
export function resolveFontSizes(
  general: Record<string, unknown>,
): Record<FontSizeKey, number> & { fontSizesVersion: number } {
  const stored = sanitizeFontSizes(general)
  if (general.fontSizesVersion !== FONT_SIZES_VERSION) {
    const legacy = general.fontSizesVersion === 2 ? VERSION_2_DEFAULTS : VERSION_1_DEFAULTS
    for (const key of Object.keys(stored) as FontSizeKey[]) {
      if (stored[key] === legacy[key]) delete stored[key]
    }
  }
  return { ...DEFAULT_FONT_SIZES, ...stored, fontSizesVersion: FONT_SIZES_VERSION }
}
