export const DEFAULT_FONT_FAMILIES = {
  chatFontFamily: '',
  composerFontFamily: '',
  editorFontFamily: '',
  terminalFontFamily: '',
  sidebarFontFamily: '',
  projectFontFamily: '',
  sessionFontFamily: '',
}

export type FontFamilyKey = keyof typeof DEFAULT_FONT_FAMILIES

const GENERIC_FONT_FAMILIES = new Set(['sans-serif', 'serif', 'monospace'])

/** 空字符串恢复默认，其余值保存单个本机字体名称或通用字体族。 */
export function sanitizeFontFamily(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return undefined
  const name = value.trim()
  return name.length <= 256 ? name : undefined
}

export function sanitizeFontFamilies(general: Record<string, unknown>): Partial<Record<FontFamilyKey, string>> {
  const families: Partial<Record<FontFamilyKey, string>> = {}
  for (const key of Object.keys(DEFAULT_FONT_FAMILIES) as FontFamilyKey[]) {
    const family = sanitizeFontFamily(general[key])
    if (family !== undefined) families[key] = family
  }
  return families
}

export function fontFamilyStack(family: string, fallback: string): string {
  if (!family) return fallback
  // 字体名可能包含空格、逗号和引号。始终把它作为一个 CSS 字符串写入。
  const name = GENERIC_FONT_FAMILIES.has(family) ? family : `"${family.replace(/[\\"]/g, '\\$&')}"`
  return `${name}, ${fallback}`
}
