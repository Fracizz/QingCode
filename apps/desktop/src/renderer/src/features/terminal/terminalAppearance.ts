// 终端外观的纯计算：对比度下限、滚动条与搜索高亮的配色，均由主题 CSS 变量推出，不直接写色值。

type Rgb = [number, number, number]

/** 解析 #rgb / #rrggbb；其他写法返回 null，由调用方回退到 xterm 默认值。 */
export function parseHexColor(color: string | undefined): Rgb | null {
  const hex = color?.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)?.[1]
  if (!hex) return null
  const full = hex.length === 3 ? hex.replace(/./g, (digit) => digit + digit) : hex
  return [0, 2, 4].map((start) => parseInt(full.slice(start, start + 2), 16)) as Rgb
}

/** 给十六进制颜色加透明度，供滚动条等需要叠在终端底色上的元素使用。 */
export function withAlpha(color: string | undefined, alpha: number): string | undefined {
  const rgb = parseHexColor(color)
  return rgb ? `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})` : undefined
}

/** WCAG 相对亮度。 */
export function relativeLuminance([r, g, b]: Rgb): number {
  const channel = (value: number) => {
    const c = value / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/**
 * xterm 的 minimumContrastRatio：浅色底取 4.5，把 TUI 写死的近白、浅黄文字压暗到可读；
 * 深色底取 3，只抬起贴近底色的暗灰字，不会把精心挑过的饱和色洗淡。
 * 无法解析底色时返回 1（xterm 默认，不做调整）。
 */
export function terminalMinimumContrast(background: string | undefined): number {
  const rgb = parseHexColor(background)
  if (!rgb) return 1
  return relativeLuminance(rgb) > 0.5 ? 4.5 : 3
}
