// 工程约定守卫：把 CLAUDE.md 与设计规范里能静态判断的条目变成测试。
// 每条规则都配有反例，规则失效时这里先失败。新增例外写进 allow 并说明原因。
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '../../..')
const desktopUi = 'apps/desktop/src/renderer/src'
const mobileUi = 'apps/mobile/web/src'
const ui = [desktopUi, mobileUi, 'packages/codex-client/src']

interface Rule {
  name: string
  /** 规范出处。 */
  source: string
  roots: string[]
  files: RegExp
  pattern: RegExp
  bad: string[]
  good: string[]
  allow?: Record<string, string>
}

const rules: Rule[] = [
  {
    name: '颜色只用主题 token',
    source: 'docs/design/contrast.md §2.1',
    roots: ui,
    files: /\.(?:tsx?|css)$/,
    pattern: /(?<![\w-])(?:(?:bg|text|border|ring|fill|stroke|from|to|via|outline|divide|shadow|decoration|caret|accent|placeholder)-(?:(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}|\[#[\da-f]{3,8}\])|bg-(?:white|black))(?![\w-])/i,
    bad: ['text-amber-300', 'hover:bg-red-500/10', 'bg-[#141414]', 'bg-white/5', 'bg-black/20'],
    good: ['text-qn-warn', 'bg-qn-danger/10', 'text-white', 'from-qn-bg'],
    allow: {
      [`${desktopUi}/components/ConnectionQr.tsx`]: '二维码必须是白底才能扫',
      [`${desktopUi}/components/DialogFrame.tsx`]: '弹窗遮罩，各主题都压暗背景',
      [`${desktopUi}/features/palette/CommandPalette.tsx`]: '弹窗遮罩，各主题都压暗背景',
    },
  },
  {
    name: '不用手形光标',
    source: 'docs/design/ui-shell.md 图标与光标',
    roots: ui,
    files: /\.(?:tsx?|css)$/,
    pattern: /(?<![\w-])(?:cursor-(?:pointer|grab|grabbing)|cursor:\s*['"]?(?:pointer|grab|grabbing))(?![\w-])/,
    bad: ['cursor-pointer', 'active:cursor-grabbing', 'cursor: grab;', "cursor: 'pointer'"],
    good: ['cursor-default', 'cursor: ew-resize;', '.xterm.xterm-cursor-pointer'],
  },
  {
    name: '电脑版不用原生表单浮层控件',
    source: 'docs/design/ui-shell.md §7',
    roots: [desktopUi],
    files: /\.tsx$/,
    pattern: /<select(?=\s)|<input\b[^>]*\btype=["'](?:checkbox|radio|date|time|datetime-local|color)["']/,
    bad: ['<select value={x}>', '<input checked type="checkbox" />', "<input type='radio'"],
    good: ['<Select value={x}>', '<input type="text" />', '替代原生 <select>：'],
  },
  {
    name: '子进程输出不用 readline 切行',
    source: 'packages/server/src/workspace/fs/searchLogic.ts splitLines',
    roots: ['packages/server/src', 'apps/desktop/src/backend', 'apps/desktop/src/main'],
    files: /\.ts$/,
    pattern: /from ['"](?:node:)?readline(?:\/promises)?['"]/,
    bad: ["import readline from 'node:readline'", "import { createInterface } from 'readline'"],
    good: ["import path from 'node:path'"],
  },
]

function walk(directory: string): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`
    return entry.isDirectory() ? walk(path) : /\.test\.tsx?$/.test(entry.name) ? [] : [path]
  })
}

const read = (file: string) => readFileSync(join(root, file), 'utf8')

/** 按全文匹配，JSX 属性换行时也能认出。 */
const scan = (text: string, pattern: RegExp) =>
  [...text.matchAll(new RegExp(pattern, `${pattern.flags}g`))].map((match) =>
    `${text.slice(0, match.index).split('\n').length} ${match[0].replace(/\s+/g, ' ')}`)

describe.each(rules)('$name（$source）', ({ roots, files, pattern, bad, good, allow = {} }) => {
  it('规则能认出反例，不误伤正例', () => {
    expect(bad.filter((text) => !pattern.test(text))).toEqual([])
    expect(good.filter((text) => pattern.test(text))).toEqual([])
  })

  it('代码符合约定', () => {
    const found = roots.flatMap(walk).filter((file) => files.test(file) && !(file in allow)).flatMap((file) =>
      scan(read(file), pattern).map((hit) => `${file}:${hit}`))
    expect(found).toEqual([])
  })

  it('例外仍然需要', () => {
    expect(Object.keys(allow).filter((file) => !pattern.test(read(file)))).toEqual([])
  })
})

it('AGENTS.md 与 CLAUDE.md 全文一致', () => {
  expect(read('AGENTS.md') === read('CLAUDE.md')).toBe(true)
})

describe('主题 token 对比度（docs/design/contrast.md §1）', () => {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16) / 255)
      .map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)) as [number, number, number]
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const contrast = (a: string, b: string) => {
    const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
    return (light + 0.05) / (dark + 0.05)
  }
  const colors = (css: string) =>
    Object.fromEntries([...css.matchAll(/--color-qn-([\w-]+):\s*(#[\da-f]{6});/gi)].map((match) => [match[1]!, match[2]!]))
  const block = (css: string, selector: string) => {
    const start = css.indexOf(`${selector} {`)
    return start < 0 ? undefined : colors(css.slice(start, css.indexOf('}', start)))
  }
  const desktop = read(`${desktopUi}/styles.css`)
  const mobile = read(`${mobileUi}/styles/theme.css`)
  const base = block(desktop, '@theme')
  const themes: [string, Record<string, string> | undefined, string[]][] = [
    ['电脑版深色', base, ['composer', 'float']],
    ['电脑版灰色', { ...base, ...block(desktop, 'html[data-theme="gray"]') }, ['composer', 'float']],
    ['电脑版浅色', { ...base, ...block(desktop, 'html[data-theme="light"]') }, ['composer', 'float']],
    ['手机版', block(mobile, '@theme'), ['composer']],
  ]
  const surfaces = ['bg', 'panel', 'card']

  it('公式与 WCAG 一致', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21)
    expect(contrast('#181818', '#6b6b6b')).toBeLessThan(4.5)
  })

  it.each(themes)('%s', (_, theme, extra) => {
    const low = [['text', 7], ['muted', 4.5], ['outline', 3]].flatMap(([color, minimum]) =>
      [...surfaces, ...(color === 'outline' ? [] : extra)].flatMap((surface) => {
        const ratio = contrast(theme![color as string]!, theme![surface]!)
        return ratio >= (minimum as number) ? [] : [`${color} / ${surface}: ${ratio.toFixed(2)} < ${minimum}`]
      }))
    expect(low).toEqual([])
  })
})
