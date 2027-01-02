import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LEGIBLE_GLASS_TRANSPARENCY } from '../../../shared/backendApi'
import { composerUnderlap } from './glass'

const read = (name: string) => readFileSync(resolve(import.meta.dirname, '..', name), 'utf8')
const styles = read('styles.css')
const glass = read('glass.css')

type Theme = 'dark' | 'gray' | 'light'
type Rgb = [number, number, number]

const block = (css: string, selector: string) => {
  const start = css.indexOf(`${selector} {`)
  expect(start, selector).toBeGreaterThanOrEqual(0)
  return css.slice(start, css.indexOf('\n}', start))
}
const value = (css: string, name: string) => css.match(new RegExp(`${name}: ([^;]+);`))?.[1]

/** 主题没有覆盖的 token 沿用深色。 */
function token(theme: Theme, name: string): string {
  const own = theme === 'dark' ? undefined
    : value(block(glass, `html[data-material="glass"][data-theme="${theme}"]`), name) ?? value(block(styles, `html[data-theme="${theme}"]`), name)
  const found = own ?? value(block(glass, 'html[data-material="glass"][data-theme]'), name) ?? value(block(styles, '@theme'), name)
  const alias = found?.match(/^var\(([^()]+)\)$/)?.[1]
  return alias ? token(theme, alias) : found!
}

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

/** 后方整片纯白（深色、灰色）或纯黑（浅色）经过滤镜后的颜色。calc 的首项是可读上限以内的取值，饱和度不影响灰阶。 */
function worstBackdrop(theme: Theme, name: string): Rgb {
  const filter = token(theme, name)
  const amount = (fn: string) => Number(filter.match(new RegExp(`${fn}\\((?:calc\\()?([\\d.]+)`))?.[1] ?? 1)
  const raw = theme === 'light' ? 0 : 255
  const level = Math.min(255, ((raw - 127.5) * amount('contrast') + 127.5) * amount('brightness'))
  return [level, level, level]
}

describe('玻璃材质', () => {
  it.each(['dark', 'gray', 'light'] as const)('%s 在可读上限和最坏背景下文字仍达到对比度要求', (theme) => {
    const fg = rgb(token(theme, '--color-qn-fg'))
    const [text, muted, dim] = ['--qn-glass-text', '--qn-glass-muted', '--qn-glass-dim'].map((name) => rgb(token(theme, name)))
    const surfaces = [
      ['--color-qn-bg', '--qn-glass-bar-filter'],
      ['--color-qn-composer', '--qn-glass-bar-filter'],
      ['--color-qn-float', '--qn-glass-filter'],
      ['--color-qn-card', '--qn-glass-filter'],
      ['--color-qn-panel', '--qn-glass-dialog-filter'],
    ] as const
    for (const [surface, filter] of surfaces) {
      const rest = mix(worstBackdrop(theme, filter), rgb(token(theme, surface)), LEGIBLE_GLASS_TRANSPARENCY / 100)
      expect(contrast(text!, rest), surface).toBeGreaterThanOrEqual(7)
      expect(contrast(muted!, rest), surface).toBeGreaterThanOrEqual(4.5)
      expect(contrast(dim!, rest), surface).toBeGreaterThanOrEqual(4)
      if (filter === '--qn-glass-bar-filter') continue
      // 菜单行悬停叠 7%、按下叠 10%，见 glass.css。
      expect(contrast(text!, mix(fg, rest, 0.07)), surface).toBeGreaterThanOrEqual(7)
      expect(contrast(muted!, mix(fg, rest, 0.1)), surface).toBeGreaterThanOrEqual(4.5)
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

  it('主按钮和勾选框的深色字在薄荷底上达到对比度要求', () => {
    expect(contrast(rgb(token('dark', '--color-qn-primary-text')), rgb(token('dark', '--color-qn-primary')))).toBeGreaterThanOrEqual(4.5)
  })

  it('正文只伸到输入框下角圆角之前，上方有快捷指令或队列时不伸入', () => {
    expect(composerUnderlap({ top: 600, bottom: 760 }, { top: 604, bottom: 720 })).toBe(108)
    expect(composerUnderlap({ top: 600, bottom: 800 }, { top: 640, bottom: 760 })).toBe(0)
    expect(composerUnderlap({ top: 0, bottom: 0 }, { top: 0, bottom: 0 })).toBe(0)
  })
})
