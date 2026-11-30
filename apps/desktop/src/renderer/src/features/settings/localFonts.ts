import { fontFamilyStack, sanitizeFontFamily } from '../../../../shared/fontFamilies'

export type LocalFontFamily = { name: string; monospace: boolean }

export async function readLocalFontFamilies(): Promise<LocalFontFamily[]> {
  const desktop = window as Window & { queryLocalFonts?: () => Promise<Array<{ family: string }>> }
  const fonts = await desktop.queryLocalFonts?.() ?? []
  const names = new Set<string>()
  for (const { family } of fonts) {
    const name = sanitizeFontFamily(family)
    if (name) names.add(name)
  }
  if (!names.size) return []
  const context = document.createElement('canvas').getContext('2d')
  return Array.from(names).sort((a, b) => a.localeCompare(b)).map((name) => {
    let monospace = false
    if (context) {
      // 本机字体 API 没有等宽标记。用拉丁字符的宽度判断，保持终端字符列对齐。
      context.font = `32px ${fontFamilyStack(name, 'sans-serif')}`
      const width = context.measureText('00000000').width
      monospace = width > 0 && ['iiiiiiii', 'WWWWWWWW', '        ']
        .every((sample) => Math.abs(context.measureText(sample).width - width) < 0.1)
    }
    return { name, monospace }
  })
}
