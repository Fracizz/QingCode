// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as markdownWorker from '@qn/codex-client/browser/markdownWorker'
import { subscribeOpen } from '../features/workspace/openers'
import { useSettingsDialog } from '../features/settings/dialogState'
import { serverCall } from '../features/workspace/serverCall'
import * as imageClipboard from '../features/composer/imageClipboard'
import * as clipboard from '../lib/clipboard'
import { browserPreviewScope, closeBrowserPreview, useBrowserPreview } from '../store/browserPreview'
import { ReplyMarkdown } from './MessageMarkdown'
import { SharedTooltip } from './SharedTooltip'
import { useMessageFileContext } from './useMessageFileContext'
import { TooltipProvider } from './primitives'

vi.mock(import('../features/workspace/serverCall'), async (importOriginal) => ({
  ...await importOriginal(), serverCall: vi.fn(),
}))
vi.mock('./useMessageFileContext', () => ({ useMessageFileContext: vi.fn() }))

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9YQAAAAASUVORK5CYII='
const imageUrl = `data:image/png;base64,${png}`
const imageFile = {
  path: '/mnt/data/报告/侧栏 预览.png', content: png, encoding: 'base64' as const,
  size: 68, mtimeMs: 0, offset: 0, length: 68, truncated: false, binary: true,
}
const markdown = '![侧栏预览](sandbox:/mnt/data/%E6%8A%A5%E5%91%8A/侧栏%20预览.png)'
let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.mocked(useMessageFileContext).mockReturnValue({ targetId: 'ssh-target', cwd: '/workspace' })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  closeBrowserPreview()
  host.remove()
  vi.restoreAllMocks()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

it('中长历史先显示原文，后台解析后复用；失败和流式收尾仍能完整格式化', async () => {
  const jobs: { text: string; finish: (tree: string | null) => void }[] = []
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: { id: number; tree: string | null } }) => void
    postMessage({ id, text }: { id: number; text: string }) {
      jobs.push({ text, finish: (tree) => this.onmessage?.({ data: { id, tree } }) })
    }
  })
  const show = (key: string, text: string, streaming = false) =>
    act(async () => root.render(<ReplyMarkdown key={key} text={text} streaming={streaming} />))
  await show('short', '**' + '短'.repeat(2044) + '**')
  expect(host.querySelector('strong')).not.toBeNull()
  expect(jobs).toHaveLength(0)
  const text = '**' + '长'.repeat(2045) + '**'
  await show('first', text)
  expect(host.textContent).toBe(text)
  expect(jobs[0]?.text).toBe(text)
  await show('other', '其他对话')
  await act(async () => jobs[0]!.finish(JSON.stringify([
    { type: 'element', tagName: 'strong', properties: {}, children: [{ type: 'text', value: '长'.repeat(2045) }] },
  ])))
  expect(host.textContent).toBe('其他对话')
  await show('first', text)
  expect(host.querySelector('strong')?.textContent).toBe('长'.repeat(2045))
  expect(jobs).toHaveLength(1)

  const failed = '**' + '回退'.repeat(1200) + '**'
  await show('failed', failed)
  await act(async () => jobs[1]!.finish(null))
  expect(host.querySelector('strong')?.textContent).toBe('回退'.repeat(1200))
  const stream = '**' + '实时'.repeat(1200) + '**'
  await show('live', stream, true)
  await show('live', stream)
  expect(host.querySelector('strong')?.textContent).toBe('实时'.repeat(1200))
  expect(jobs).toHaveLength(2)
})

it('悬停回复中的网页链接显示完整地址及可选标题', async () => {
  const url = 'https://example.com/downloads/setup.exe?q=one%20two#release'
  vi.useFakeTimers()
  try {
    await act(() => root.render(<><SharedTooltip /><ReplyMarkdown streaming={false}
      text={`[下载安装包](${url}) · [下载详情](${url} "发布说明")`} /></>))
    const [download, details] = host.querySelectorAll('a')
    const hover = (link: HTMLAnchorElement) => act(() => {
      link.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
      vi.advanceTimersByTime(400)
    })
    const tooltip = () => document.querySelector('[role="tooltip"]')?.textContent

    await hover(download!)
    expect(tooltip()).toBe(url)
    await hover(details!)
    expect(tooltip()).toBe(`发布说明\n${url}`)
  } finally {
    vi.useRealTimers()
  }
})

it('回复链接默认打开内置浏览器，右键可用系统浏览器或复制原地址', async () => {
  const url = 'https://example.com/docs?q=one%20two#start'
  const openExternalLink = vi.fn(async () => true)
  vi.stubGlobal('qn', { browserPreview: {}, openExternalLink, requestPort: vi.fn() })
  const copy = vi.spyOn(clipboard, 'copyText').mockResolvedValue(true)
  const openFile = vi.fn()
  const unsubscribe = subscribeOpen(openFile)
  const rightClick = (element: Element) => act(() => {
    element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))
  })
  const labels = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) => item.textContent)
  const select = (label: string) => act(() => {
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === label)!
    item.click()
  })
  try {
    await act(() => root.render(<ReplyMarkdown streaming={false}
      text={`[文档](${url}) · [文件](./src/a.ts#L42C3) · \`src/b.ts:10\``} />))
    const [web, file] = host.querySelectorAll<HTMLAnchorElement>('a')
    await rightClick(web!)
    expect(labels()).toEqual(['在默认浏览器中打开', '复制链接地址', '复制链接文字'])
    await select('在默认浏览器中打开')
    expect(openExternalLink).toHaveBeenCalledExactlyOnceWith(url)
    expect(useBrowserPreview.getState().request).toBeNull()
    await act(() => web!.click())
    const preview = useBrowserPreview.getState().request
    expect(preview).toMatchObject({ initialUrl: url, scope: browserPreviewScope(null, null),
      sourceScope: browserPreviewScope('ssh-target', '/workspace'), targetId: 'ssh-target' })
    expect(openExternalLink).toHaveBeenCalledOnce()
    await act(() => web!.click())
    expect(useBrowserPreview.getState().request?.id).not.toBe(preview?.id)
    await rightClick(web!)
    await select('复制链接地址')
    expect(copy).toHaveBeenLastCalledWith(url)
    await rightClick(web!)
    await select('复制链接文字')
    expect(copy).toHaveBeenLastCalledWith('文档')

    await rightClick(file!)
    expect(labels()).toEqual(['打开文件', '复制路径', '复制引用'])
    await select('复制路径')
    expect(copy).toHaveBeenLastCalledWith('/workspace/src/a.ts')
    await rightClick(file!)
    await select('复制引用')
    expect(copy).toHaveBeenLastCalledWith('./src/a.ts#L42C3')
    await rightClick(file!)
    await select('打开文件')
    expect(openFile).toHaveBeenCalledExactlyOnceWith({
      kind: 'file', targetId: 'ssh-target', path: '/workspace/src/a.ts', searchWorktrees: true, line: 42, column: 3,
    })
    const path = host.querySelector<HTMLElement>('code [role="button"]')!
    await rightClick(path)
    await select('复制路径')
    expect(copy).toHaveBeenLastCalledWith('/workspace/src/b.ts')
    // button 元素会让长路径整块换行居中，路径须是可随正文断行的行内元素，并保留键盘操作。
    expect(path.tagName).toBe('SPAN')
    openFile.mockClear()
    await act(() => path.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(openFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: '/workspace/src/b.ts', line: 10 }))
    window.getSelection()!.selectAllChildren(path)
    await act(() => path.click())
    expect(openFile).toHaveBeenCalledOnce()
    window.getSelection()!.removeAllRanges()
    await act(() => path.click())
    expect(openFile).toHaveBeenCalledTimes(2)
  } finally {
    unsubscribe()
  }
})

it('没有项目时点击链接也能从设置页打开内置浏览器', async () => {
  const url = 'https://example.com/help'
  const openExternalLink = vi.fn(async () => true)
  vi.stubGlobal('qn', { browserPreview: {}, openExternalLink, requestPort: vi.fn() })
  vi.mocked(useMessageFileContext).mockReturnValue(null)
  useSettingsDialog.setState({ open: true, section: 'about' })
  try {
    await act(() => root.render(<ReplyMarkdown streaming={false} text={`[帮助](${url})`} />))
    await act(() => host.querySelector('a')!.click())
    expect(useSettingsDialog.getState().open).toBe(false)
    expect(useBrowserPreview.getState().request).toMatchObject({
      scope: browserPreviewScope(null, null), targetId: null, initialUrl: url,
    })
    expect(openExternalLink).not.toHaveBeenCalled()
  } finally {
    useSettingsDialog.setState({ open: false, section: undefined })
  }
})

it('Markdown 表格按列复制和导出 CSV，展开时保留原始对齐', async () => {
  const table = '| 名称 | 值 |\n| --- | ---: |\n| **甲**, "乙" | =1+1 |\n| `  丙  ` | -42 |'
  const copy = vi.spyOn(clipboard, 'copyText').mockResolvedValue(true)
  let csv: Blob | undefined
  const createUrl = vi.fn((blob: Blob) => { csv = blob; return 'blob:table' })
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = createUrl
    static override revokeObjectURL = vi.fn()
  })
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    expect(this.download).toBe('table.csv')
  })
  const button = (label: string, scope: ParentNode = host) => scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
  await act(() => root.render(<TooltipProvider><ReplyMarkdown streaming={false} text={table} /></TooltipProvider>))
  await act(() => button('复制表格').click())
  expect(copy).toHaveBeenCalledExactlyOnceWith('名称\t值\n甲, "乙"\t\'=1+1\n 丙 \t-42', button('复制表格'))
  await act(() => button('展开表格').click())
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.querySelector('th:last-child')?.getAttribute('style')).toBe('text-align: right;')
  expect(dialog.querySelectorAll('tr')).toHaveLength(3)
  await act(() => button('下载 CSV', dialog).click())
  expect(download).toHaveBeenCalledOnce()
  expect(csv?.type).toBe('text/csv;charset=utf-8')
  expect(await csv?.text()).toBe('名称,值\r\n"甲, ""乙""",\'=1+1\r\n" 丙 ",-42')
  expect([...(new Uint8Array(await csv!.arrayBuffer()).slice(0, 3))]).toEqual([0xef, 0xbb, 0xbf])
})

it('在回复完成后从会话目标读取沙箱图片并接入预览', async () => {
  vi.mocked(serverCall).mockResolvedValue(imageFile)
  await act(() => root.render(<ReplyMarkdown text={markdown} streaming />))
  expect(serverCall).not.toHaveBeenCalled()
  expect(host.textContent).toBe('侧栏预览')

  await act(() => root.render(<ReplyMarkdown text={markdown} streaming={false} />))
  expect(serverCall).toHaveBeenCalledExactlyOnceWith('ssh-target', 'fs.project.preview', {
    root: '/mnt/data', path: '报告/侧栏 预览.png', encoding: 'base64',
  })
  const preview = host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!
  expect(preview.querySelector('img')?.getAttribute('src')).toBe(imageUrl)
  await act(() => preview.querySelector('img')!.dispatchEvent(new Event('error')))
  expect(host.querySelector('img')).toBeNull()
  expect(host.textContent).toBe('侧栏预览（图片加载失败）')
})

it('历史消息里的沙箱图片可加载，包在链接内时沿用链接交互', async () => {
  vi.mocked(serverCall).mockResolvedValue(imageFile)
  await act(() => root.render(<ReplyMarkdown text={`[${markdown}](https://example.com)`} streaming={false} />))
  expect(host.querySelector('a img')?.getAttribute('src')).toBe(imageUrl)
  expect(host.querySelector('a')?.getAttribute('href')).toBe('https://example.com')
  expect(host.querySelector('button')).toBeNull()
})

it('从另一主机再次打开相同 Markdown 复用解析树，图片按当前目标读取并重新校验网址', async () => {
  const restore = vi.spyOn(markdownWorker, 'markdownTreePlugin')
  vi.mocked(serverCall).mockResolvedValue(imageFile)
  const text = `**摘要** ${markdown} [访问](javascript:invalid)`
  await act(async () => root.render(<ReplyMarkdown key="a" text={text} streaming={false} />))
  expect(restore).not.toHaveBeenCalled()
  expect(vi.mocked(serverCall).mock.calls[0]?.[0]).toBe('ssh-target')
  vi.mocked(useMessageFileContext).mockReturnValue({ targetId: 'other', cwd: '/other' })
  await act(async () => root.render(<ReplyMarkdown key="b" text={text} streaming={false} />))
  expect(restore).toHaveBeenCalledOnce()
  expect(vi.mocked(serverCall).mock.calls[1]?.[0]).toBe('other')
  expect(host.querySelector('strong')?.textContent).toBe('摘要')
  expect(host.querySelector('a[href^="javascript"]')).toBeNull()
})

it('沙箱图片缺失、超出读取上限或路径无效时显示替代文本', async () => {
  vi.mocked(serverCall).mockRejectedValueOnce(new Error('文件不存在'))
    .mockResolvedValueOnce({ ...imageFile, truncated: true })
  const text = [
    '![缺失](sandbox:/mnt/data/missing.png)',
    '![过大](sandbox:/mnt/data/large.png)',
    '![目录外](sandbox:/mnt/other/image.png)',
    '![上级目录](sandbox:/mnt/data/%2e%2e/image.png)',
    '![转义斜杠](sandbox:/mnt/data/sub%2fimage.png)',
    '![格式不支持](sandbox:/mnt/data/image.svg)',
  ].join('\n\n')
  await act(() => root.render(<ReplyMarkdown text={text} streaming={false} />))
  expect(serverCall).toHaveBeenCalledTimes(2)
  expect(host.querySelector('img')).toBeNull()
  expect([...host.querySelectorAll('p')].map((p) => p.textContent)).toEqual([
    '缺失（图片加载失败）', '过大（图片加载失败）', '目录外（图片加载失败）',
    '上级目录（图片加载失败）', '转义斜杠（图片加载失败）', '格式不支持（图片加载失败）',
  ])
})

it('三张沙箱截图的文字链接可在消息内打开并按正文顺序翻页', async () => {
  vi.mocked(serverCall).mockResolvedValue(imageFile)
  const labels = ['桌面修改前', '桌面修改后', '手机网页截图']
  const paths = ['desktop-before.png', 'desktop.png', 'mobile.png'].map((file) => 'qingcode-inline-labels/' + file)
  const text = paths.map((path, index) => `[${labels[index]}](sandbox:/mnt/data/${path})`).join(' · ')
  await act(() => root.render(<ReplyMarkdown text={text} streaming />))
  expect(serverCall).not.toHaveBeenCalled()
  await act(() => root.render(<ReplyMarkdown text={text} streaming={false} />))
  expect(vi.mocked(serverCall).mock.calls).toEqual(paths.map((path) => [
    'ssh-target', 'fs.project.preview', { root: '/mnt/data', path, encoding: 'base64' },
  ]))
  const buttons = [...host.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]')]
  expect(buttons.map((button) => button.textContent)).toEqual(labels)
  expect(host.querySelector('img')).toBeNull()
  const proto = HTMLDialogElement.prototype
  const show = Object.getOwnPropertyDescriptor(proto, 'showModal')
  Object.defineProperty(proto, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
  try {
    await act(() => buttons[1]!.click())
    const dialog = host.querySelector('dialog[open]')!
    expect(dialog.querySelector('img')?.getAttribute('src')).toBe(imageUrl)
    expect(dialog.querySelector('h2')?.textContent).toBe('桌面修改后')
    await act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="下一张图片"]')!.click())
    expect(dialog.querySelector('h2')?.textContent).toBe('手机网页截图')
  } finally {
    host.querySelector('dialog')?.removeAttribute('open')
    if (show) Object.defineProperty(proto, 'showModal', show)
    else Reflect.deleteProperty(proto, 'showModal')
  }
})

it('文字链接遇到文件缺失时给出反馈，目录外路径不发起读取', async () => {
  vi.mocked(serverCall).mockRejectedValue(new Error('文件不存在'))
  await act(() => root.render(<ReplyMarkdown streaming={false}
    text="[缺失](sandbox:/mnt/data/missing.png) · [目录外](sandbox:/mnt/data/%2e%2e/image.png)" />))
  expect(serverCall).toHaveBeenCalledTimes(1)
  expect(host.textContent).toBe('缺失（图片加载失败） · 目录外')
  expect(host.querySelector('a, button')).toBeNull()
})

it('沙箱报告默认预览，图标和压缩包直接下载，右键可复制路径', async () => {
  vi.stubGlobal('navigator', Object.create(navigator, { pdfViewerEnabled: { value: true } }))
  const downloadFile = vi.fn(async () => true)
  vi.stubGlobal('qn', { downloadFile })
  const copy = vi.spyOn(clipboard, 'copyText').mockResolvedValue(true)
  const openFile = vi.fn()
  const unsubscribe = subscribeOpen(openFile)
  try {
    await act(() => root.render(<TooltipProvider><ReplyMarkdown streaming={false} text={
      '[报告](sandbox:/mnt/data/mbm/MBM-inspection.pdf) · [源稿](sandbox:/mnt/data/mbm/MBM.html) · [实测](sandbox:/mnt/data/mbm/test%20report.md) · [归档](sandbox:/mnt/data/a.zip) · [越界](sandbox:/mnt/data/%2e%2e/x.zip)'
    } /></TooltipProvider>))
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('button')]
    expect(buttons.map((button) => button.textContent)).toEqual(['报告', '', '源稿', '', '实测', '', '归档', ''])
    expect(host.textContent).toContain('越界')
    for (const index of [0, 2, 4]) await act(() => buttons[index]!.click())
    expect(openFile.mock.calls.map(([request]) => request.path)).toEqual([
      '/mnt/data/mbm/MBM-inspection.pdf', '/mnt/data/mbm/MBM.html', '/mnt/data/mbm/test report.md',
    ])
    expect(downloadFile).not.toHaveBeenCalled()
    await act(() => buttons[5]!.click())
    expect(downloadFile).toHaveBeenCalledWith('ssh-target', '/mnt/data', 'mbm/test report.md', false, undefined)
    await act(() => buttons[6]!.click())
    expect(downloadFile).toHaveBeenCalledWith('ssh-target', '/mnt/data', 'a.zip', false, undefined)
    expect(openFile).toHaveBeenCalledTimes(3)
    await act(() => {
      buttons[0]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))
    })
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    expect(items.map((item) => item.textContent)).toEqual(['下载到本机', '下载并打开', '在应用内打开', '复制路径'])
    await act(() => items[3]!.click())
    expect(copy).toHaveBeenCalledWith('/mnt/data/mbm/MBM-inspection.pdf')
  } finally {
    unsubscribe()
  }
})

it('对话图片右键可查看大图、复制和另存为，沙箱图片另存为按原文件下载', async () => {
  vi.mocked(serverCall).mockResolvedValue(imageFile)
  const downloadFile = vi.fn(async () => true)
  vi.stubGlobal('qn', { downloadFile })
  await act(() => root.render(<TooltipProvider><ReplyMarkdown text={markdown} streaming={false} /></TooltipProvider>))
  const button = host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!
  await act(() => {
    button.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))
  })
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  expect(items.map((item) => item.textContent)).toEqual(['查看大图', '复制图片', '图片另存为…', '复制路径'])
  await act(() => items[2]!.click())
  expect(downloadFile).toHaveBeenCalledWith('ssh-target', '/mnt/data', '报告/侧栏 预览.png', false, undefined)
})

it('看图窗口右键菜单挂在弹窗内，可复制和按原文件另存，方向键不翻页', async () => {
  vi.mocked(serverCall).mockResolvedValue(imageFile)
  const downloadFile = vi.fn(async () => true)
  vi.stubGlobal('qn', { downloadFile })
  const copy = vi.spyOn(imageClipboard, 'copyImage').mockResolvedValue(true)
  const proto = HTMLDialogElement.prototype
  const show = Object.getOwnPropertyDescriptor(proto, 'showModal')
  Object.defineProperty(proto, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
  try {
    await act(() => root.render(<TooltipProvider><ReplyMarkdown text={`${markdown}\n\n${markdown}`} streaming={false} /></TooltipProvider>))
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!.click())
    const dialog = host.querySelector('dialog[open]')!
    const openMenu = async () => {
      await act(() => {
        dialog.querySelector('img')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))
      })
      return [...dialog.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    }
    const items = await openMenu()
    expect(items.map((item) => item.textContent)).toEqual(['复制图片', '图片另存为…', '复制路径'])
    await act(() => {
      items[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    expect(dialog.querySelector('[aria-label="图片位置"]')?.textContent).toBe('1 / 2')
    await act(async () => items[0]!.click())
    expect(copy.mock.lastCall![0].src).toBe(imageUrl)
    expect(dialog.querySelector('header [role="status"]')?.textContent).toBe('已复制图片')
    await act(async () => (await openMenu())[1]!.click())
    expect(downloadFile).toHaveBeenCalledWith('ssh-target', '/mnt/data', '报告/侧栏 预览.png', false, undefined)
  } finally {
    host.querySelector('dialog')?.removeAttribute('open')
    if (show) Object.defineProperty(proto, 'showModal', show)
    else Reflect.deleteProperty(proto, 'showModal')
  }
})

it('Mermaid 在流式阶段保留代码，完成后渲染，仍能切回原文', async () => {
  const text = '```mermaid\nflowchart LR\n A-->B\n```'
  const observe = await import('@qn/codex-client/browser/mermaidPreview')
  const draw = vi.spyOn(observe, 'observeMermaid').mockImplementation((_element, _code, update) => {
    update('data:image/svg+xml,test')
    return () => {}
  })
  await act(() => root.render(<TooltipProvider><ReplyMarkdown streaming text={text} /></TooltipProvider>))
  expect(draw).not.toHaveBeenCalled()
  expect(host.querySelector('pre')?.textContent).toContain('A-->B')
  await act(() => root.render(<TooltipProvider><ReplyMarkdown streaming={false} text={text} /></TooltipProvider>))
  expect(host.querySelector('img[alt="Mermaid"]')).not.toBeNull()
  await act(() => host.querySelector<HTMLButtonElement>('[aria-label="查看源码"]')!.click())
  expect(host.querySelector('pre')?.textContent).toContain('A-->B')
})

it('Windows 回复目录下的文件清单可预览，正文同名路径仍按会话目录解析', async () => {
  const cwd = 'D:\\code\\nem-panel'
  vi.mocked(useMessageFileContext).mockReturnValue({ targetId: 'windows', cwd })
  const open = vi.fn()
  const stop = subscribeOpen(open)
  const text = '文件在 `docs/internal/reports/` 下：\n\n- `2026-Q4-release-notes.md`\n- `2026-Q4-release-notes.html`\n- `assets/2026-q4/cli-flow.svg`\n\n另见 `assets/2026-q4/cli-flow.svg`'
  try {
    await act(() => root.render(<ReplyMarkdown streaming text={text} />))
    expect(host.querySelector('li a')).toBeNull()
    await act(() => root.render(<ReplyMarkdown streaming={false} text={text} />))
    const links = host.querySelectorAll<HTMLElement>('li a')
    expect([...links].map((link) => link.textContent)).toEqual(['2026-Q4-release-notes.md', '2026-Q4-release-notes.html', 'assets/2026-q4/cli-flow.svg'])
    for (const link of links) await act(() => link.click())
    await act(() => host.querySelector<HTMLElement>('p code [role="button"]')!.click())
    expect(open.mock.calls.map(([request]) => request.path)).toEqual([
      cwd + '\\docs\\internal\\reports\\2026-Q4-release-notes.md',
      cwd + '\\docs\\internal\\reports\\2026-Q4-release-notes.html',
      cwd + '\\docs\\internal\\reports\\assets\\2026-q4\\cli-flow.svg',
      cwd + '\\assets\\2026-q4\\cli-flow.svg',
    ])
    expect(open.mock.calls[1]![0]).toMatchObject({ targetId: 'windows', preview: true })
  } finally {
    stop()
  }
})
