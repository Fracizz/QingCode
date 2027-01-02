import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LEGIBLE_GLASS_TRANSPARENCY } from '../../../shared/backendApi'
import { composerUnderlap } from './glass'

const root = resolve(import.meta.dirname, '../../../../../..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')
const material = read('packages/codex-client/browser/glass-material.css')

type Theme = 'dark' | 'gray' | 'light'
type Rgb = [number, number, number]

const block = (css: string, selector: string) => {
  const start = css.indexOf(`${selector} {`)
  expect(start, selector).toBeGreaterThanOrEqual(0)
  return css.slice(start, css.indexOf('\n}', start))
}
const value = (css: string, name: string) => css.match(new RegExp(`${name}: ([^;]+);`))?.[1]

type Tokens = (theme: Theme, name: string) => string

/** 后面的样式表覆盖前面的；主题没有覆盖的 token 沿用深色。 */
function tokensOf(base: string, themed: (theme: Theme) => string, glass: string): Tokens {
  const find = (sheets: [string, string][], name: string) =>
    sheets.map(([css, selector]) => css.includes(`${selector} {`) ? value(block(css, selector), name) : undefined).find(Boolean)
  const token: Tokens = (theme, name) => {
    const own = `html[data-material="glass"][data-theme="${theme}"]`
    const shared = 'html[data-material="glass"][data-theme]'
    const found = (theme === 'dark' ? undefined : find([[glass, own], [material, own], [base, themed(theme)]], name))
      ?? find([[glass, shared], [material, shared], [base, '@theme']], name)
    const alias = found?.match(/^var\(([^()]+)\)$/)?.[1]
    return alias ? token(theme, alias) : found!
  }
  return token
}

const DESKTOP = 'apps/desktop/src/renderer/src'
const MOBILE = 'apps/mobile/web/src/styles'
const token = tokensOf(read(`${DESKTOP}/styles.css`), (theme) => `html[data-theme="${theme}"]`, read(`${DESKTOP}/glass.css`))
const mobile = tokensOf(read(`${MOBILE}/theme.css`) + read(`${MOBILE}/shell.css`), (theme) => `:root[data-theme="${theme}"]`, read(`${MOBILE}/glass.css`))

const rgb = (hex: string) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as Rgb
const mix = (top: Rgb, bottom: Rgb, alpha: number) => top.map((channel, i) => channel * alpha + bottom[i]! * (1 - alpha)) as Rgb
const luminance = (color: Rgb) => {
  const [r, g, b] = color.map((channel) => {
    const c = channel / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }) as Rgb
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a: Rgb, b: Rgb) => {
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y)
  return (light! + 0.05) / (dark! + 0.05)
}

/** 后方最坏的内容：深色、灰色为纯白，浅色为纯黑。 */
const worst = (theme: Theme): Rgb => theme === 'light' ? [0, 0, 0] : [255, 255, 255]

/** 后方颜色经过滤镜后的结果。calc 的首项是可读上限以内的取值，饱和度不影响灰阶。 */
function filtered(theme: Theme, name: string, color: Rgb): Rgb {
  // 两端共用一套滤镜。
  const filter = token(theme, name)
  const amount = (fn: string) => Number(filter.match(new RegExp(`${fn}\\((?:calc\\()?([\\d.]+)`))?.[1] ?? 1)
  return color.map((channel) => Math.min(255, ((channel - 127.5) * amount('contrast') + 127.5) * amount('brightness'))) as Rgb
}

describe('玻璃材质', () => {
  it.each(['dark', 'gray', 'light'] as const)('%s 在可读上限和最坏背景下文字仍达到对比度要求', (theme) => {
    const fg = rgb(token(theme, '--color-qn-fg'))
    const [text, muted, dim] = ['--qn-glass-text', '--qn-glass-muted', '--qn-glass-dim'].map((name) => rgb(token(theme, name)))
    const surfaces = [
      ['--color-qn-composer', '--qn-glass-bar-filter'],
      ['--color-qn-float', '--qn-glass-filter'],
      ['--color-qn-card', '--qn-glass-filter'],
      ['--color-qn-panel', '--qn-glass-dialog-filter'],
    ] as const
    for (const [surface, filter] of surfaces) {
      const rest = mix(filtered(theme, filter, worst(theme)), rgb(token(theme, surface)), LEGIBLE_GLASS_TRANSPARENCY / 100)
      expect(contrast(text!, rest), surface).toBeGreaterThanOrEqual(7)
      expect(contrast(muted!, rest), surface).toBeGreaterThanOrEqual(4.5)
      expect(contrast(dim!, rest), surface).toBeGreaterThanOrEqual(4)
      // 玻璃上的引用、选项等小卡片再叠 6%，见 --qn-glass-tile。输入框滤镜较亮，正文放宽到 6:1。
      const tile = mix(fg, rest, 0.06)
      expect(contrast(text!, tile), `tile ${surface}`).toBeGreaterThanOrEqual(6)
      expect(contrast(muted!, tile), `tile ${surface}`).toBeGreaterThanOrEqual(4.5)
      if (filter === '--qn-glass-bar-filter') continue
      // 菜单行悬停叠 7%、按下叠 10%，见 glass.css。
      expect(contrast(text!, mix(fg, rest, 0.07)), surface).toBeGreaterThanOrEqual(7)
      expect(contrast(muted!, mix(fg, rest, 0.1)), surface).toBeGreaterThanOrEqual(4.5)
    }
  })

  it.each(['dark', 'gray', 'light'] as const)('%s 的顶栏在可读上限和最坏背景下达到对比度要求，没有内容时与主区同色', (theme) => {
    const [text, muted, dim] = ['--qn-glass-text', '--qn-glass-muted', '--qn-glass-dim'].map((name) => rgb(token(theme, name)))
    const veil = Number(token(theme, '--qn-glass-veil').match(/calc\(([\d.]+)/)![1]) * LEGIBLE_GLASS_TRANSPARENCY / 100
    for (const name of ['--qn-ambient-base', '--qn-ambient-1', '--qn-ambient-2', '--qn-ambient-3']) {
      // 主区至少留 30% 底色，见 --qn-glass-main。
      const pane = mix(rgb(token(theme, '--color-qn-bg')), rgb(token(theme, name)), 0.3)
      const rest = filtered(theme, '--qn-glass-head-filter', mix(worst(theme), pane, veil))
      expect(contrast(text!, rest), name).toBeGreaterThanOrEqual(7)
      expect(contrast(muted!, rest), name).toBeGreaterThanOrEqual(4.5)
      expect(contrast(dim!, rest), name).toBeGreaterThanOrEqual(4)
      const idle = filtered(theme, '--qn-glass-head-filter', pane)
      expect(contrast(idle, pane), name).toBeLessThan(1.25)
    }
  })

  it.each(['dark', 'gray', 'light'] as const)('%s 的区域完全透明时，柔光上的文字仍达到对比度要求', (theme) => {
    const fg = rgb(token(theme, '--color-qn-fg'))
    const [text, muted, dim] = ['--color-qn-text', '--qn-pane-muted', '--qn-pane-dim'].map((name) => rgb(token(theme, name)))
    for (const name of ['--qn-ambient-base', '--qn-ambient-1', '--qn-ambient-2', '--qn-ambient-3']) {
      const ambient = rgb(token(theme, name))
      // 行悬停叠 7%、选中叠 13%，见 glass.css。
      const selected = mix(fg, ambient, 0.13)
      expect(contrast(text!, ambient), name).toBeGreaterThanOrEqual(7)
      expect(contrast(text!, selected), name).toBeGreaterThanOrEqual(4.5)
      expect(contrast(muted!, mix(fg, ambient, 0.07)), name).toBeGreaterThanOrEqual(4.5)
      expect(contrast(dim!, ambient), name).toBeGreaterThanOrEqual(4)
      expect(contrast(dim!, selected), name).toBeGreaterThanOrEqual(3)
      expect(contrast(rgb(token(theme, '--color-qn-accent')), ambient), name).toBeGreaterThanOrEqual(4.5)
      for (const state of ['--color-qn-ok', '--color-qn-warn', '--color-qn-danger']) {
        expect(contrast(rgb(token(theme, state)), ambient), `${state} ${name}`).toBeGreaterThanOrEqual(3)
      }
    }
  })

  it.each(['dark', 'gray', 'light'] as const)('手机版 %s 的浮层、顶栏和卡片达到对比度要求', (theme) => {
    const color = (name: string) => rgb(mobile(theme, name))
    const passes = (surface: Rgb, names: string[], label: string) => names.forEach((name, i) =>
      expect(contrast(color(name), surface), `${name} ${label}`).toBeGreaterThanOrEqual([7, 4.5, 4][i]!))
    const t = LEGIBLE_GLASS_TRANSPARENCY / 100
    for (const [surface, filter] of [
      ['--color-qn-composer', '--qn-glass-bar-filter'], ['--color-qn-composer', '--qn-glass-filter'],
      ['--color-qn-panel', '--qn-glass-dialog-filter'], ['--color-qn-popup', '--qn-glass-filter'],
    ] as const) {
      const rest = mix(filtered(theme, filter, worst(theme)), color(surface), t)
      passes(rest, ['--qn-glass-text', '--qn-glass-muted', '--qn-glass-dim'], surface)
    }
    const veil = Number(mobile(theme, '--qn-glass-veil').match(/calc\(([\d.]+)/)![1]) * t
    // 卡片底色：先提亮 18% × 透明度，再按主区的不透明度叠在柔光上；浅色是白卡片，至少留 55%。
    const card = theme === 'light' ? [255, 255, 255] as Rgb : mix([255, 255, 255], color('--color-qn-card'), 0.18 * t)
    for (const name of ['--color-qn-bg', '--color-qn-grouped', '--qn-ambient-1', '--qn-ambient-2']) {
      const page = color(name)
      const text = ['--color-qn-text', '--qn-pane-muted', '--qn-pane-dim']
      passes(page, text, name)
      passes(mix(card, page, theme === 'light' ? 0.55 : 0.33), text, `card ${name}`)
      passes(filtered(theme, '--qn-glass-head-filter', mix(worst(theme), page, veil)), ['--color-qn-text', '--qn-glass-muted'], `header ${name}`)
      expect(contrast(color('--color-qn-accent'), page), name).toBeGreaterThanOrEqual(4.5)
      // 错误和警告提示条叠 14% 的同色，文字掺 25% 正文色，见 glass.css。
      for (const tone of ['--color-qn-danger', '--color-qn-warn']) {
        expect(contrast(mix(color(tone), color('--color-qn-text'), 0.75), mix(color(tone), page, 0.14)), `${tone} ${name}`).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('主按钮和勾选框的深色字在薄荷底上达到对比度要求', () => {
    expect(contrast(rgb(token('dark', '--color-qn-primary-text')), rgb(token('dark', '--color-qn-primary')))).toBeGreaterThanOrEqual(4.5)
  })

  it('正文只伸到输入框下角圆角之前，上方有快捷指令或队列时不伸入', () => {
    expect(composerUnderlap({ top: 600, bottom: 760 }, { top: 604, bottom: 720 })).toBe(108)
    expect(composerUnderlap({ top: 600, bottom: 800 }, { top: 640, bottom: 760 })).toBe(0)
    expect(composerUnderlap({ top: 0, bottom: 0 }, { top: 0, bottom: 0 })).toBe(0)
  })
})
