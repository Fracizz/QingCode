// 工程约定守卫：把 CLAUDE.md 与设计规范里能静态判断的条目变成测试。
// 每条规则都配有反例，规则失效时这里先失败。新增例外写进 allow 并说明原因。
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { PROJECT_AVATAR_COLORS } from './projectAvatar'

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
    name: '卡片、浮层和按钮不画外框',
    source: 'docs/design/ui-shell.md 边界与分层',
    roots: [desktopUi, mobileUi],
    files: /\.tsx$/,
    pattern: /(?<![\w:-])border (?:border-dashed )?border-qn-/,
    bad: ['rounded-xl border border-qn-border', 'border border-dashed border-qn-outline'],
    good: ['border-b border-qn-border', 'divide-y divide-qn-border', 'border-2 border-dashed border-qn-brand', 'forced-colors:border'],
    allow: {
      [`${desktopUi}/components/ui.tsx`]: '复选框靠外框识别',
      [`${desktopUi}/components/shell/Sidebar.tsx`]: '搜索框是输入控件',
      [`${desktopUi}/features/handoff/HandoffDialog.tsx`]: '单选圆点靠外框识别',
      [`${mobileUi}/components/MessageMarkdown.tsx`]: '表格线用于区分单元格',
    },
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
    name: '电脑版图标只用 12、14、16px 三档',
    source: 'docs/design/ui-shell.md 间距与尺寸',
    roots: [desktopUi],
    files: /\.tsx$/,
    pattern: /\bsize=\{[^}]*(?<![\w.])(?:9|1[01357])(?![\w.])[^}]*\}/,
    bad: ['<Copy size={13} />', '<X size={11} />', '<Icon size={mobile ? 16 : 15} />'],
    good: ['<Copy size={14} />', '<Paperclip size={18} />', '<Icon size={size} />', '<Logo size={56} />'],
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
  {
    name: '会话状态文字只在固定位置显示',
    source: 'docs/design/ui-shell.md 核心规范 1',
    roots: [desktopUi, mobileUi],
    files: /\.tsx$/,
    pattern: /\bsessionStatusLabels\b|<SessionStatusBadge\b/,
    bad: ['{sessionStatusLabels[status]}', '<SessionStatusBadge status={status} />'],
    good: ["import type { SessionStatus } from '@qn/codex-client'"],
    allow: {
      [`${desktopUi}/components/shell/ThreadRow.tsx`]: '侧栏会话行是电脑版显示会话状态的固定位置',
      [`${desktopUi}/components/shell/AttentionButton.tsx`]: '收起的项目和主机看不到会话行，由侧栏「待处理」菜单写明原因',
      [`${desktopUi}/components/shell/SessionStatusBadge.tsx`]: '顶栏徽标，空闲、运行中和已完成时不显示',
      [`${desktopUi}/components/shell/MainHeader.tsx`]: '主聊顶栏放置徽标',
      [`${desktopUi}/features/terminal/TerminalChatPane.tsx`]: '终端聊天顶栏放置徽标',
      [`${desktopUi}/components/SideChatTabs.tsx`]: '未显示的侧聊不在侧栏单独成行，由切换条的悬停提示和读屏名称说明圆点含义',
      [`${mobileUi}/components/WorkspaceThreadRow.tsx`]: '工作台会话行是手机版显示会话状态的固定位置',
      [`${mobileUi}/components/ChatPage.tsx`]: '手机一次只显示一个页面，对话页看不到会话行，由顶栏显示',
    },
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

interface JsxTag {
  name: string
  line: number
  /** className 里出现的全部类名；条件写法的各个分支都算，同文件的字符串常量会展开。 */
  classes: string[]
}

/** 按语法树列出 JSX 标签，菜单、浮层和对话框的内容默认不展开。 */
function jsxTags(text: string, { overlays = true } = {}): JsxTag[] {
  const source = ts.createSourceFile('view.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const constants = new Map<string, ts.Expression>()
  const tags: JsxTag[] = []
  const collect = (node: ts.Node, visit: (node: ts.Node) => void) => { visit(node); ts.forEachChild(node, (child) => collect(child, visit)) }
  collect(source, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) constants.set(node.name.text, node.initializer)
  })
  const words = (node: ts.Node, seen: ReadonlySet<string> = new Set()): string[] => {
    const found: string[] = []
    collect(node, (item) => {
      if (ts.isStringLiteralLike(item) || ts.isTemplateHead(item) || ts.isTemplateMiddle(item) || ts.isTemplateTail(item)) found.push(...item.text.split(/\s+/))
      const value = ts.isIdentifier(item) && !seen.has(item.text) ? constants.get(item.text) : undefined
      // 只展开写着类名的常量，不跟进组件里的其他变量。
      if (value && (ts.isStringLiteralLike(value) || ts.isTemplateExpression(value) || ts.isConditionalExpression(value))) {
        found.push(...words(value, new Set([...seen, (item as ts.Identifier).text])))
      }
    })
    return found.filter(Boolean)
  }
  const visit = (node: ts.Node): void => {
    const tag = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : undefined
    if (tag) {
      const name = tag.tagName.getText(source)
      if (!overlays && /(?:Content|Dialog|Modal)$/.test(name)) return
      const value = tag.attributes.properties.find((item): item is ts.JsxAttribute => ts.isJsxAttribute(item) && item.name.getText(source) === 'className')?.initializer
      tags.push({ name, line: source.getLineAndCharacterOfPosition(tag.getStart(source)).line + 1, classes: value ? words(value) : [] })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return tags
}

const desktopViews = walk(desktopUi).filter((file) => file.endsWith('.tsx'))

describe('电脑版按钮（docs/design/ui-shell.md §7 按钮）', () => {
  /** 共用按钮上改了外观的类名。次要按钮可以加危险色和弱化色文字，实心按钮不能改文字颜色。 */
  const overrides = ({ classes }: JsxTag) => {
    if (!classes.some((item) => item === 'qn-button' || item === 'qn-button-subtle')) return []
    return classes.filter((item) => {
      const name = item.split(':').at(-1)!
      if (name === 'text-qn-danger' || name === 'text-qn-muted') return !classes.includes('qn-button-subtle')
      return /^(?:bg-|text-(?:ui|qn|white|xs|sm|base|lg|\[)|rounded|p[xytrblse]?-|h-|min-h-|size-|opacity-|leading-|font-|border|shadow)/.test(name)
    })
  }
  const allow: Record<string, string> = {
    [`${desktopUi}/components/ChatRequestCard.tsx`]: '同一组件的手机分支使用手机版的 .qn-button',
  }
  const found = (file: string) => jsxTags(read(file)).flatMap((tag) => overrides(tag).map((item) => `${file}:${tag.line} ${item}`))

  it('规则能认出反例，不误伤正例', () => {
    const check = (text: string) => jsxTags(text).flatMap(overrides)
    expect(check('<button className="qn-button text-qn-danger" />')).toEqual(['text-qn-danger'])
    expect(check("<button className={cn('qn-button', on && 'hover:bg-qn-danger')} />")).toEqual(['hover:bg-qn-danger'])
    expect(check("const small = 'px-2 py-1'; <button className={`${small} qn-button-subtle`} />")).toEqual(['px-2', 'py-1'])
    expect(check('<button className="qn-button-subtle qn-button-sm ml-2 flex shrink-0 gap-1 text-left text-qn-danger" />')).toEqual([])
    expect(check('<div className="rounded-lg px-2" />')).toEqual([])
  })

  it('共用按钮只加布局类，尺寸和危险样式用变体', () => {
    expect(desktopViews.filter((file) => !(file in allow)).flatMap(found)).toEqual([])
  })

  it('例外仍然需要', () => {
    expect(Object.keys(allow).filter((file) => !found(file).length)).toEqual([])
  })

  it('自写样式的按钮只减不增', () => {
    const custom = desktopViews.flatMap((file) => jsxTags(read(file))
      .filter(({ name, classes }) => name === 'button' && !classes.some((item) => /^qn-(?!press$)/.test(item)))
      .map(({ line }) => `${file}:${line}`))
    expect(custom.length, '新按钮用 .qn-button、.qn-button-subtle、IconButton 或已有的列表行组件；减少后把数字改小').toBe(161)
  })
})

describe('常驻区域的元素清单（docs/design/ui-shell.md 核心规范 4）', () => {
  // 这些区域一直在屏幕上，每加一项都会分走正文的注意力。菜单、浮层和对话框里的内容不计入。
  const regions: Record<string, string> = {
    'components/shell/TitleBar.tsx': 'Logo IconButton button IconButton RateLimitBadge RightPanelControls',
    'components/shell/RightPanelControls.tsx': 'IconButton IconButton IconButton',
    'components/shell/MainHeader.tsx': 'button SessionStatusBadge IconButton ChatFindButton IconButton',
    'components/TargetStatusItems.tsx': 'StatusDot GitBranchBadge PullBadge TargetMetrics AgentCliUpdateStatus',
    'components/shell/Sidebar.tsx': 'SidebarNavItem SidebarNavItem SidebarNavItem AttentionButton IconButton IconButton IconButton IconButton SearchField Segmented WorkspaceSearchResults '
      + 'TargetSectionHeader ProjectTree TargetConnectError ProjectTreeStatus MixedProjectTree ErrorNote LegacyBanner HubMenu '
      + 'IconButton IconButton StatusDot IconButton HelpMenu button BrandMark BrandMark ResizeHandle Logo',
  }
  // 只负责布局、折叠、触发或加载动画的组件，以及由变量给出的图标，不单独占一项。
  const structural = /^(?:Menu\w*|Tip|Collapse|ChatMainHeaderFrame|ChatHeaderTools|LoadingIcon|\w+Icon)$/

  it.each(Object.entries(regions))('%s', (file, expected) => {
    const text = read(`${desktopUi}/${file}`)
    const icons = /import \{([^}]*)\} from 'lucide-react'/.exec(text)?.[1]?.split(',').map((item) => item.trim()) ?? []
    const actual = jsxTags(text, { overlays: false }).map(({ name }) => name)
      .filter((name) => (name === 'button' || /^[A-Z]/.test(name)) && !structural.test(name) && !icons.includes(name))
    expect(actual.join(' '), '先看能否放进菜单、悬停提示或对话流；确需常驻时更新清单，并写进 ui-shell.md §3 的表格').toBe(expected)
  })
})

it('repository agent instructions are byte-identical', () => {
  expect(readFileSync(join(root, 'AGENTS.md')).equals(readFileSync(join(root, 'CLAUDE.md')))).toBe(true)
})

it('the repository guide stays within 50–100 lines and routes to files in the checkout', () => {
  const guide = read('AGENTS.md')
  const lines = guide.trimEnd().split('\n').length
  expect(lines).toBeGreaterThanOrEqual(50)
  expect(lines).toBeLessThanOrEqual(100)

  const links = [...guide.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)].map((match) => match[1]!)
  expect(links.length).toBeGreaterThan(0)
  const unresolved = links.filter((link) => {
    const target = resolve(root, link)
    const fromRoot = relative(root, target)
    return isAbsolute(link) || fromRoot.startsWith('..') || !existsSync(target)
  })
  expect(unresolved).toEqual([])
})

describe('动效档位（docs/design/ui-shell.md §8）', () => {
  // 循环指示（加载、星芒、光标）、启动页与错峰延迟不属于操作反馈，减少动效的 0.01ms 也不算。
  const literals = (css: string) => [...css.replace(/\/\*[\s\S]*?\*\//g, '')
    .matchAll(/(?<![\w-])(?:transition|animation)(?:-duration|-timing-function)?:([^;}]*)/g)]
    .map(([declaration, value]) => [declaration.replace(/\s+/g, ' '), value!] as const)
    .filter(([, value]) => !/infinite|splash|!important/.test(value) && !/^\s*none\s*$/.test(value))
    .filter(([, value]) => /(?<![\w.-])\d*\.?\d+m?s\b|cubic-bezier|(?<![\w-])ease(?:-in|-out|-in-out)?(?![\w-])/.test(value.replace(/var\([^()]*\)/g, '')))
    .map(([declaration]) => declaration)
  const tokens = (css: string) => Object.fromEntries([...css.matchAll(/(--qn-(?:motion|ease)-[\w-]+):\s*([^;]+);/g)].map((match) => [match[1]!, match[2]!]))

  it('规则能认出临时值，不误伤正例', () => {
    expect(['transition: opacity 160ms ease;', 'transition:\n  width 0.2s;', 'animation: a var(--qn-motion-short) ease-out;', 'transition-duration: 90ms;']
      .filter((css) => literals(css).length === 0)).toEqual([])
    expect(['transition: opacity var(--qn-motion-short) var(--qn-ease-out);', 'animation: spin 2s linear infinite;', 'animation-delay: 120ms;',
      'animation: qn-enter calc(var(--qn-splash-fade, 750ms) - var(--qn-enter-delay)) var(--qn-ease-out);', 'transition: none;']
      .flatMap(literals)).toEqual([])
  })

  it('样式表的过渡和动画只用档位变量', () => {
    const files = [desktopUi, mobileUi].flatMap(walk).filter((file) => file.endsWith('.css'))
    expect(files.flatMap((file) => literals(read(file)).map((hit) => `${file}: ${hit}`))).toEqual([])
  })

  it('组件不写临时时长与曲线类名', () => {
    const pattern = /(?<![\w-])(?:duration-(?:\d+|\[)|ease-(?:in|out|in-out|linear|\[))(?![\w-])/
    const files = [desktopUi, mobileUi].flatMap(walk).filter((file) => file.endsWith('.tsx'))
    expect(files.flatMap((file) => scan(read(file), pattern).map((hit) => `${file}:${hit}`))).toEqual([])
  })

  it('两端同名档位取值一致，脚本常量与样式一致', () => {
    const desktop = tokens(read(`${desktopUi}/styles.css`))
    const mobile = tokens(read(`${mobileUi}/styles/shell.css`))
    const shared = Object.keys(desktop).filter((name) => name in mobile)
    expect(shared).toEqual(expect.arrayContaining(['--qn-motion-exit', '--qn-motion-short', '--qn-motion-medium', '--qn-motion-long', '--qn-motion-page', '--qn-ease-out']))
    expect(shared.filter((name) => desktop[name] !== mobile[name])).toEqual([])
    const constants = [...read(`${desktopUi}/lib/motion.ts`).matchAll(/export const MOTION_(\w+) = (\d+)/g)]
    expect(constants.length).toBeGreaterThan(0)
    expect(constants.filter(([, name, value]) => desktop[`--qn-motion-${name!.toLowerCase()}`] !== `${value}ms`)).toEqual([])
  })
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

  it('项目头像两端同色，白字对比度不低于 4.5:1', () => {
    const project = (theme: Record<string, string> | undefined) =>
      Object.entries(theme!).filter(([name]) => name.startsWith('project-'))
    const palette = project(base)
    expect(palette.map(([name]) => name)).toEqual(Array.from({ length: PROJECT_AVATAR_COLORS }, (_, i) => `project-${i + 1}`))
    expect(project(block(mobile, '@theme'))).toEqual(palette)
    expect(palette.filter(([, color]) => contrast(color, '#ffffff') < 4.5)).toEqual([])
  })
})
