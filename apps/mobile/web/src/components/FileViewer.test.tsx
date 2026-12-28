// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import * as client from '../client'
import { useApp, type ViewerState } from '../store'
import { clearToasts, useToasts } from '../toast'
import { FileViewer } from './FileViewer'
import { FileActionsContext, Markdown } from './MessageMarkdown'

const content = '# 标题\n\n正文 **加粗**\n'
const viewer = (path: string, line: number | null = null): ViewerState => ({
  mode: 'file', targetId: 't', path, cwd: '/repo', line, loading: false, loadingMore: false, error: null,
  file: { path, content, encoding: 'utf8', size: content.length, offset: 0, length: content.length, truncated: false, binary: false },
  diff: null, diffSource: null, diffTruncated: false, notice: null,
})

afterEach(() => {
  useApp.setState({ viewer: null, projects: [], activeId: null, connections: [], selectedTargetId: null })
  clearToasts()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mount(state: ViewerState) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // jsdom 没有 scrollIntoView，行号跳转会调用它。
  Element.prototype.scrollIntoView ??= vi.fn()
  const host = document.createElement('div')
  const root = createRoot(host)
  useApp.setState({ viewer: state })
  await act(() => root.render(<FileViewer />))
  return { host, root }
}

it('Markdown 文件默认显示预览，可切到源码再切回', async () => {
  const { host, root } = await mount(viewer('/repo/README.md'))
  try {
    expect(host.querySelector('.qn-markdown-file h1')?.textContent).toBe('标题')
    expect(host.querySelector('.qn-code')).toBeNull()
    const toggle = host.querySelector<HTMLButtonElement>('button[aria-label="查看源码"]')!
    await act(() => toggle.click())
    expect(host.querySelector('.qn-markdown-file')).toBeNull()
    expect(host.querySelector('.qn-code')?.textContent).toContain('# 标题')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Markdown 预览"]')!.click())
    expect(host.querySelector('.qn-markdown-file strong')?.textContent).toBe('加粗')
  } finally {
    await act(() => root.unmount())
  }
})

it('README 中的居中标题、图标、徽章和导航正常渲染，源码仍保留标签', async () => {
  const state = viewer('/repo/README.zh-CN.md', 5)
  const text = [
    '<p align="center">', '  <img src="./branding/icon.svg" alt="图标" width="96" />', '</p>', '',
    '<h1 align="center">QingCode</h1>', '',
    '<p align="center"><a href="./帮助.md"><strong>帮助</strong></a> · <a href="#快速开始">开始</a></p>', '',
    '<a href="https://example.org"><img src="https://example.org/badge?v=1&amp;l=2" alt="版本"></a>', '',
    '## 快速开始', '', '混排 <b>加粗 **重点**</b> 和 `<p>`。',
  ].join('\n')
  state.file!.content = text
  useApp.setState({ activeId: 'pc', connections: [{ id: 'pc', name: 'PC', desktopName: 'PC', createdAt: 0,
    host: 'pc.example', port: 38500, fp: 'a'.repeat(64), token: 'test-token' }] })
  const read = vi.spyOn(client, 'serverRpc').mockResolvedValue({ encoding: 'base64', content: 'PHN2Zy8+' })
  const { host, root } = await mount(state)
  try {
    const preview = host.querySelector('.qn-markdown-file')!
    expect(preview.querySelector('h1[align="center"][data-qn-source-start="5"]')?.textContent).toBe('QingCode')
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ id: 'pc' }), {
      targetId: 't', method: 'fs.read', params: { path: '/repo/branding/icon.svg', encoding: 'base64' },
    })
    expect(preview.querySelector('p[align="center"] img[width="96"]')?.getAttribute('src')).toBe('data:image/svg+xml;base64,PHN2Zy8+')
    expect(preview.querySelector('[role=link] strong')?.textContent).toBe('帮助')
    const badge = preview.querySelector('a[href="https://example.org"] img')!
    expect(badge.getAttribute('src')).toBe('https://example.org/badge?v=1&l=2')
    await act(() => { badge.dispatchEvent(new Event('error')) })
    expect(preview.querySelector('a[href="https://example.org"]')?.textContent).toBe('版本')
    const jump = vi.spyOn(preview.querySelector('h2')!, 'scrollIntoView')
    await act(() => preview.querySelector<HTMLAnchorElement>('a[href^="#"]')!.click())
    expect(jump).toHaveBeenCalledWith({ block: 'start' })
    expect(preview.querySelector('b strong')?.textContent).toBe('重点')
    expect(preview.querySelector('code')?.textContent).toBe('<p>')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="查看源码"]')!.click())
    expect(host.querySelector('.qn-code')?.textContent).toContain('<h1 align="center">QingCode</h1>')
  } finally {
    await act(() => root.unmount())
  }
})

it('预览只保留安全的排版，脚本、事件和危险地址不生效，围栏里的 HTML 仍是代码', async () => {
  const state = viewer('/repo/doc.md')
  state.file!.content = [
    '<div style="position:fixed" onclick="bad()" id="other"><script>bad()</script><iframe src="bad"></iframe>',
    '<style>body{display:none}</style><a href="javascript:bad()">文字</a>',
    '<img src="data:text/html,bad" onerror="bad()"><img src="../private.png" alt="跨目录"></div>', '',
    '```html', '<h1>示例</h1>', '```', '', '**正文**',
  ].join('\n')
  useApp.setState({ activeId: 'pc', connections: [{ id: 'pc', name: 'PC', desktopName: 'PC', createdAt: 0,
    host: 'pc.example', port: 38500, fp: 'a'.repeat(64), token: 'test-token' }] })
  const read = vi.spyOn(client, 'serverRpc')
  const { host, root } = await mount(state)
  try {
    const preview = host.querySelector('.qn-markdown-file')!
    expect(preview.querySelector('script, iframe, style, [style], [onclick], [onerror], #other, a, img, h1')).toBeNull()
    expect(read).not.toHaveBeenCalled()
    expect(preview.textContent).not.toContain('bad()')
    expect(preview.querySelector('pre')?.textContent).toContain('<h1>示例</h1>')
    expect(preview.querySelector('strong')?.textContent).toBe('正文')
  } finally {
    await act(() => root.unmount())
  }
})

it('手机点流式回复中的 Windows 临时 HTML 链接，分块加载完整后预览', async () => {
  const path = 'C:/Users/me/AppData/Local/Temp/compare.html'
  const head = '<h1>Q4</h1>'.padEnd(1024 * 1024)
  const tail = '<p>end</p><script>document.body.dataset.loaded = 1</script>'.padEnd(400 * 1024)
  const base = { path, size: head.length + tail.length, mtimeMs: 2, encoding: 'utf8', binary: false }
  const read = vi.spyOn(client, 'serverRpc')
    .mockResolvedValueOnce({ ...base, content: head, offset: 0, length: head.length, truncated: true })
    .mockResolvedValueOnce({ ...base, content: tail, offset: head.length, length: tail.length, truncated: false })
  useApp.setState({ activeId: 'pc', connections: [{ id: 'pc', name: 'PC', desktopName: 'PC', createdAt: 0,
    host: 'pc.example', port: 38500, fp: 'a'.repeat(64), token: 'test-token' }] })
  useApp.setState({ selectedTargetId: 't' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const actions = { cwd: 'C:/repo', openFile: useApp.getState().openFile, openDiff: vi.fn() }
  try {
    await act(() => root.render(<>
      <FileActionsContext.Provider value={actions}>
        <Markdown text={`[查看对比](file:///${path})`} streaming />
      </FileActionsContext.Provider>
      <FileViewer />
    </>))
    await act(() => host.querySelector<HTMLElement>('[role="link"]')!.click())
    expect(read).toHaveBeenNthCalledWith(1, expect.anything(), {
      targetId: 't', method: 'fs.read', params: { path, length: 1024 * 1024, searchWorktrees: true },
    })
    expect(read).toHaveBeenNthCalledWith(2, expect.anything(), {
      targetId: 't', method: 'fs.read', params: { path, offset: head.length, length: 1024 * 1024 },
    })
    expect(host.querySelector('iframe')!.getAttribute('sandbox')).toBe('allow-scripts')
    expect(host.querySelector('iframe')!.srcdoc).toContain('<p>end</p><script>document.body.dataset.loaded = 1</script>')
    expect(host.textContent).not.toContain('加载更多')
  } finally {
    await act(() => root.unmount())
  }
})

it('文件开头的元数据显示为代码块，表格保留列对齐', async () => {
  const state = viewer('/repo/doc.md')
  state.file!.content = '---\nname: demo\n---\n\n| 项目 | 数量 |\n| --- | ---: |\n| a | 3 |'
  const { host, root } = await mount(state)
  try {
    const preview = host.querySelector('.qn-markdown-file')!
    expect(preview.querySelector('pre')?.textContent).toBe('name: demo\n')
    expect(preview.querySelector('h2, hr')).toBeNull()
    expect([...preview.querySelectorAll<HTMLElement>('th:last-child, td:last-child')].map((cell) => cell.style.textAlign))
      .toEqual(['right', 'right'])
  } finally {
    await act(() => root.unmount())
  }
})

it('含脚本的 HTML 在独立源运行，保留页面交互、折叠与原始布局，可切回完整源码', async () => {
  const state = viewer('/repo/preview.html')
  const html = `<style>summary { color: purple }</style><div class="viz-carousel">
    <section data-variant="手机"><details open><summary>分支</summary>main</details></section>
    <section data-variant="平板" hidden>右上角卡片</section></div>
    <script>window.QnNative.postMessage('should not run')</script>
    <meta http-equiv="refresh" content="0;url=https://example.invalid">
    <link rel="preconnect" href="https://example.invalid">
    <iframe srcdoc="<script>shouldNotRun()</script>"></iframe>
    <img src="https://example.invalid/a.png" srcset="https://example.invalid/b.png" onerror="shouldNotRun()">
    <img src="data:image/png;base64,AA==" alt="本地图">
    <input type="file">
    <a href="https://example.invalid" ping="https://example.invalid/ping" target="_top" onclick="shouldNotRun()">外链</a>`
  const { host, root } = await mount({ ...state, file: { ...state.file!, content: html, size: html.length, length: html.length } })
  try {
    const iframe = host.querySelector('iframe')!
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts')
    const preview = new DOMParser().parseFromString(iframe.srcdoc, 'text/html')
    expect(preview.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content')).toContain("default-src 'none'")
    expect(preview.querySelector('[data-variant="平板"]')?.hasAttribute('hidden')).toBe(true)
    expect(preview.querySelector('details[open] summary')?.textContent).toBe('分支')
    expect([...preview.querySelectorAll('style')].some((style) => style.textContent?.includes('summary { color: purple }'))).toBe(true)
    expect(host.textContent).not.toContain('页面脚本已停用')
    expect(preview.querySelector('script')?.textContent).toContain('window.QnNative')
    expect(preview.querySelector('a')?.getAttribute('onclick')).toBe('shouldNotRun()')
    expect(preview.querySelector('img[alt="本地图"]')?.getAttribute('src')).toBe('data:image/png;base64,AA==')
    expect(preview.querySelector('iframe, link, meta[http-equiv="refresh"], input, [href], [ping]')).toBeNull()
    expect(preview.querySelector('meta[http-equiv]')?.getAttribute('content')).toContain("img-src data: blob:")
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="查看源码"]')!.click())
    expect(host.querySelector('iframe')).toBeNull()
    expect(host.querySelector('.qn-code')?.textContent).toContain("window.QnNative.postMessage('should not run')")
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="HTML 预览"]')!.click())
    expect(host.querySelector('iframe')).not.toBeNull()
    await act(() => useApp.setState({ viewer: { ...state, file: { ...state.file!, truncated: true } } }))
    expect(host.querySelector('iframe')).toBeNull()
  } finally {
    await act(() => root.unmount())
  }
})

it('Android 完成资源加载后才打开独立窗口，可切换源码并关闭，主页面不嵌入脚本', async () => {
  vi.stubGlobal('QnNative', { request: vi.fn() })
  vi.useFakeTimers()
  const state = viewer('/repo/page.html')
  state.file!.content = '<img src="pic.png"><button onclick="this.textContent=1">试试</button>'
  useApp.setState({ activeId: 'pc', connections: [{ id: 'pc', name: 'PC', desktopName: 'PC', createdAt: 0,
    host: 'pc.example', port: 38500, fp: 'a'.repeat(64), token: 'test-token' }] })
  let finish!: (value: unknown) => void
  const image = new Promise((resolve) => { finish = resolve })
  vi.spyOn(client, 'serverRpc').mockReturnValue(image)
  let dismiss!: (value: string) => void
  const native = vi.spyOn(client, 'callDevice').mockImplementation(async (method) =>
    method === 'preview.html' ? new Promise<string>((resolve) => { dismiss = resolve }) : true)
  const { host, root } = await mount(state)
  try {
    await act(() => vi.advanceTimersByTime(850))
    expect(host.querySelector('iframe')!.getAttribute('sandbox')).toBe('')
    expect(native).not.toHaveBeenCalled()
    await act(() => finish({ encoding: 'base64', content: 'AA==', truncated: false }))
    expect(host.querySelector('iframe')).toBeNull()
    expect(native).toHaveBeenCalledTimes(1)
    expect(native).toHaveBeenCalledWith('preview.html', expect.objectContaining({
      html: expect.stringContaining('data:image/png;base64,AA=='), title: 'page.html',
    }), 0)
    const { id, html } = native.mock.calls[0]![1] as { id: string; html: string }
    expect(html).toContain('onclick="this.textContent=1"')
    await act(() => dismiss('source'))
    expect(host.querySelector('.qn-code')?.textContent).toContain('pic.png')
    expect(native).toHaveBeenCalledWith('preview.close', { id })
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="HTML 预览"]')!.click())
    await act(() => dismiss('close'))
    expect(useApp.getState().viewer).toBeNull()
  } finally {
    await act(() => root.unmount())
  }
})

it('Android 带行号先看源码，独立窗口不可用时只显示无脚本的静态页', async () => {
  vi.stubGlobal('QnNative', { request: vi.fn() })
  const native = vi.spyOn(client, 'callDevice').mockRejectedValue(new Error('unavailable'))
  const state = viewer('/repo/page.html', 1)
  state.file!.content = '<p>正文</p><script>alert(1)</script>'
  const { host, root } = await mount(state)
  try {
    expect(native).not.toHaveBeenCalled()
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="HTML 预览"]')!.click())
    expect(host.textContent).toContain('已显示静态页面')
    expect(host.querySelector('iframe')!.getAttribute('sandbox')).toBe('')
    expect(host.querySelector('iframe')!.srcdoc).not.toContain('alert(1)')
  } finally {
    await act(() => root.unmount())
  }
})

it('Windows 临时 HTML 经当前电脑读取相邻图片和样式，CSS 图片相对于样式表，重复引用只读一次', async () => {
  const dir = 'C:\\Users\\me\\AppData\\Local\\Temp\\preview'
  const state = viewer(dir + '\\preview.html')
  state.file!.content = `<link rel="stylesheet" href="./styles/page.css?v=1" media="screen">
    <style>p{background:url(./bg.webp)}</style>
    <h1 style="background-image:url('bg.webp')">预览</h1>
    <img src="./机器%201.png?size=1#top" alt="机器"><img src="机器 1.png">
    <img src="../private.png"><img src="%2e%2e%5cprivate.png"><img src="D:/private.png">
    <img src="//other/a.png"><img src="https://example.invalid/b.png">
    <link rel="stylesheet" href="file:///private.css"><img src="auth.json">`
  useApp.setState({ activeId: 'pc', connections: [{ id: 'pc', name: 'PC', desktopName: 'PC', createdAt: 0,
    host: 'pc.example', port: 38500, fp: 'a'.repeat(64), token: 'test-token' }] })
  const read = vi.spyOn(client, 'serverRpc').mockImplementation(async (_conn, request) => {
    if (request.method !== 'fs.read') throw new Error('unexpected')
    const { path, encoding } = request.params
    const content = path.endsWith('.css')
      ? '/* </STYLE><img id="injected"> */ body { background: url("../bg.webp") }'
      : 'AA=='
    return { path, encoding, content, truncated: false }
  })
  const { host, root } = await mount(state)
  try {
    expect(read).toHaveBeenCalledTimes(3)
    for (const [path, encoding] of [['styles\\page.css', 'utf8'], ['机器 1.png', 'base64'], ['bg.webp', 'base64']]) {
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ id: 'pc' }), {
        targetId: 't', method: 'fs.read', params: expect.objectContaining({
          path: dir + '\\' + path, encoding, ...(encoding === 'utf8' ? { htmlPath: state.path } : {}),
        }),
      })
    }
    const frame = host.querySelector('iframe')!
    expect(frame.getAttribute('sandbox')).toBe('')
    const doc = new DOMParser().parseFromString(frame.srcdoc, 'text/html')
    expect(doc.querySelector('style[media="screen"]')?.textContent).toContain('data:image/webp;base64,AA==')
    expect(doc.querySelector('h1')?.getAttribute('style')).toContain('data:image/webp;base64,AA==')
    expect(doc.querySelectorAll('img[src]')).toHaveLength(2)
    expect(doc.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AA==')
    expect(doc.querySelector('link, #injected')).toBeNull()
    expect(host.textContent).not.toContain('未能加载')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="查看源码"]')!.click())
    expect(host.querySelector('.qn-code')?.textContent).toContain('机器%201.png')
  } finally {
    await act(() => root.unmount())
  }
})

it('HTML 的图片缺失或被截断时保留其他内容，切换文件后忽略旧结果', async () => {
  const state = viewer('/repo/page.html')
  state.file!.content = '<img src="missing.png" alt="图片"><img src="large.jpg"><img src="ok.png">'
  useApp.setState({ activeId: 'pc', connections: [{ id: 'pc', name: 'PC', desktopName: 'PC', createdAt: 0,
    host: 'pc.example', port: 38500, fp: 'a'.repeat(64), token: 'test-token' }] })
  const read = vi.spyOn(client, 'serverRpc').mockRejectedValueOnce(new Error('missing'))
    .mockResolvedValueOnce({ content: 'AA==', encoding: 'base64', truncated: true })
    .mockResolvedValueOnce({ content: 'AQ==', encoding: 'base64' })
  const { host, root } = await mount(state)
  try {
    const doc = new DOMParser().parseFromString(host.querySelector('iframe')!.srcdoc, 'text/html')
    expect(doc.querySelector('img[alt="图片"]')?.hasAttribute('src')).toBe(false)
    expect(doc.querySelectorAll('img[src]')).toHaveLength(1)
    expect(host.textContent).toContain('部分本地图片或样式未能加载')
    vi.useFakeTimers()
    let finish!: (value: unknown) => void
    read.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    await act(() => useApp.setState({ viewer: { ...state, path: '/repo/slow.html',
      file: { ...state.file!, content: '<h1>先看正文</h1>' + '<img src="slow.png">'.repeat(8) } } }))
    await act(() => vi.advanceTimersByTimeAsync(1000))
    expect(host.querySelector('iframe')!.srcdoc).toContain('先看正文')
    expect(host.textContent).toContain('正在加载本地图片和样式')
    const next = viewer('/repo/new.html')
    next.file!.content = '<h1>新文件</h1>'
    await act(() => useApp.setState({ viewer: next }))
    await act(() => finish({ content: 'AA==', encoding: 'base64' }))
    expect(host.querySelector('iframe')!.srcdoc).toContain('新文件')
    expect(host.textContent).not.toContain('未能加载')
    expect(read).toHaveBeenCalledTimes(4)
  } finally {
    await act(() => root.unmount())
  }
})

it('HTML 原型保留根元素主题和自定义变量，无脚本时不提示', async () => {
  const state = viewer('/repo/prototype.html')
  const html = `<!doctype html><html lang="zh-CN" class="light" onload="x()"><head><title>原型</title>
    <style>.dark { --muted: #a1a1aa }</style></head><body class="dark" data-theme="dark" style="margin: 0">
    <p style="color: var(--muted)">说明</p></body></html>`
  const { host, root } = await mount({ ...state, file: { ...state.file!, content: html, size: html.length, length: html.length } })
  try {
    const preview = new DOMParser().parseFromString(host.querySelector('iframe')!.srcdoc, 'text/html')
    expect(preview.documentElement.getAttribute('class')).toBe('light')
    expect(preview.documentElement.getAttribute('lang')).toBe('zh-CN')
    expect(preview.documentElement.getAttribute('onload')).toBe('x()')
    expect(preview.body.getAttribute('class')).toBe('dark')
    expect(preview.body.dataset.theme).toBe('dark')
    expect(preview.querySelector('title')?.textContent).toBe('原型')
    // 预览默认变量放在层里，页面同名变量不再被覆盖。
    const styles = [...preview.querySelectorAll('head style')].map((style) => style.textContent)
    expect(styles[0]).toMatch(/^@layer qn-preview \{/)
    expect(styles[1]).toContain('.dark { --muted: #a1a1aa }')
    expect(host.querySelector('iframe')!.getAttribute('sandbox')).toBe('allow-scripts')
    expect(host.textContent).not.toContain('页面脚本已停用')
  } finally {
    await act(() => root.unmount())
  }
  const plain = '<p>静态内容</p>'
  const again = await mount({ ...state, file: { ...state.file!, content: plain, size: plain.length, length: plain.length } })
  try {
    expect(again.host.textContent).not.toContain('页面脚本已停用')
  } finally {
    await act(() => again.root.unmount())
  }
})

it('带行号打开 Markdown 时默认渲染相应段落，切换源码时保留行号定位', async () => {
  const { host, root } = await mount(viewer('/repo/README.md', 3))
  try {
    const paragraph = host.querySelector('.qn-markdown-file p')
    expect(paragraph?.textContent).toBe('正文 加粗')
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(paragraph)
    expect(host.querySelector('.qn-code')).toBeNull()
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="查看源码"]')!.click())
    expect(host.querySelector('.qn-code-row-hit')).not.toBeNull()
    expect(host.querySelector('button[aria-label="Markdown 预览"]')).not.toBeNull()
    await act(() => useApp.setState({ viewer: viewer('/repo/README.md', 3) }))
    expect(host.querySelector('.qn-markdown-file h1')).not.toBeNull()
    await act(() => useApp.setState({ viewer: viewer('/repo/a.ts') }))
    expect(host.querySelector('.qn-markdown-file')).toBeNull()
    expect(host.querySelector('button[aria-label="查看源码"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
  }
})

it('预览顶栏复制完整文件路径，切换文件后复制当前路径', async () => {
  const path = 'D:\\项目\\说明 文档.md'
  const copyText = vi.spyOn(client, 'copyText').mockResolvedValue(false)
  const { host, root } = await mount(viewer(path, 3))
  try {
    const copy = host.querySelector<HTMLButtonElement>('button[aria-label="复制路径"]')!
    await act(() => copy.click())
    expect(copyText).toHaveBeenLastCalledWith(path)
    expect(useToasts.getState().items.map((item) => item.message)).toContain('已复制路径')

    await act(() => useApp.setState({ viewer: viewer('/repo/src/main.ts') }))
    await act(() => copy.click())
    expect(copyText).toHaveBeenLastCalledWith('/repo/src/main.ts')
  } finally {
    await act(() => root.unmount())
  }
})

it('文本文件可复制全文，截断时说明，二进制不提供', async () => {
  const copyText = vi.spyOn(client, 'copyText').mockResolvedValue(true)
  const state = viewer('/repo/README.md')
  const { host, root } = await mount(state)
  const button = () => [...host.querySelectorAll('button')].find((item) => item.textContent === '复制全文')
  try {
    await act(() => button()!.click())
    expect(copyText).toHaveBeenLastCalledWith(content, button())
    await act(() => useApp.setState({ viewer: { ...state, file: { ...state.file!, truncated: true } } }))
    await act(() => button()!.click())
    expect(useToasts.getState().items.map((item) => item.message)).toContain('文件未完整加载，仅复制了已加载的内容')
    await act(() => useApp.setState({ viewer: { ...viewer('/repo/a.bin'), file: { ...state.file!, path: '/repo/a.bin', binary: true } } }))
    expect(button()).toBeUndefined()
  } finally {
    await act(() => root.unmount())
  }
})

it('截断的二进制文件从预览启动完整下载，关闭预览后仍提示保存结果', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('QnNative', { postMessage: vi.fn() })
  const address = { host: 'pc.example', port: 38500, fp: 'a'.repeat(64), token: 'test-token' }
  const project = { id: 'p', targetId: 't', name: 'repo', path: '/D:/Code/Repo', lastOpenedAt: 0 }
  useApp.setState({
    activeId: 'pc',
    connections: [{ ...address, id: 'pc', name: 'PC', desktopName: 'PC', createdAt: 0 }],
    projects: [project],
  })
  const path = 'dist/app.apk'
  const size = 800_000
  const job = { id: 'apk', path, name: 'app.apk', size, written: 0, state: 'running', auto: true }
  const callDevice = vi.spyOn(client, 'callDevice').mockResolvedValueOnce(job)
    .mockResolvedValueOnce({ ...job, state: 'done', written: size })
  const state = viewer('d:\\code\\Repo\\dist\\app.apk')
  const { host, root } = await mount({ ...state, file: { ...state.file!, content: '', binary: true, truncated: true, size, length: 0 } })
  try {
    expect(host.textContent).toContain('已截断')
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent === '下载')!
    await act(() => button.click())
    expect(callDevice).toHaveBeenCalledWith('download.start', {
      ...address, projectId: 'p', targetId: 't', path, name: 'app.apk', size,
    }, 300_000)
    expect(useToasts.getState().items).toContainEqual(expect.objectContaining({
      message: '正在下载 app.apk · 0%', actionLabel: '取消下载',
    }))

    await act(() => useApp.getState().closeViewer())
    await act(() => vi.advanceTimersByTimeAsync(1000))
    expect(callDevice).toHaveBeenCalledWith('download.status', { id: 'apk' }, 2_000)
    expect(useToasts.getState().items.some((item) => item.actionLabel === '取消下载')).toBe(false)
    expect(useToasts.getState().items.map((item) => item.message)).toContain('已下载 app.apk，保存在 下载/QingCode')
  } finally {
    await act(() => root.unmount())
  }
})

it('下载入口只匹配同一目标上的项目目录', async () => {
  vi.stubGlobal('QnNative', { postMessage: vi.fn() })
  useApp.setState({
    activeId: 'pc',
    projects: [
      { id: 'p1', targetId: 't', name: 'repo', path: '/repo', lastOpenedAt: 0 },
      { id: 'p2', targetId: 'other', name: 'repo2', path: '/repo2', lastOpenedAt: 0 },
    ],
  })
  const { host, root } = await mount(viewer('/repo/releases/app.apk'))
  try {
    expect(host.textContent).toContain('下载')
    await act(() => useApp.setState({ viewer: viewer('/repo2/app.apk') }))
    expect(host.textContent).not.toContain('下载')
  } finally {
    await act(() => root.unmount())
  }
})

it('从终端打开其他项目的文件时查询该目标的项目，仍可下载', async () => {
  vi.stubGlobal('QnNative', { postMessage: vi.fn() })
  useApp.setState({
    activeId: 'pc',
    connections: [{ host: 'pc.example', port: 38500, fp: 'a'.repeat(64), token: 'test-token', id: 'pc', name: 'PC', desktopName: 'PC', createdAt: 0 }],
    projects: [],
  })
  const rpc = vi.spyOn(client.getGateway(), 'rpc').mockResolvedValue([
    { id: 'p', targetId: 't', name: 'repo', path: 'D:\\code\\repo', lastOpenedAt: 0 },
  ])
  const { host, root } = await mount(viewer('D:/code/repo/release/app.apk'))
  try {
    expect(rpc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'pc' }), 'projects.list', { targetId: 't' })
    expect(host.textContent).toContain('下载')
    await act(() => useApp.setState({ viewer: viewer('D:/other/app.apk') }))
    expect(host.textContent).not.toContain('下载')
  } finally {
    await act(() => root.unmount())
    rpc.mockRestore()
  }
})

it('完整 PDF 交给内置查看器，截断时释放地址并保留下载', async () => {
  vi.stubGlobal('navigator', Object.create(navigator, { pdfViewerEnabled: { value: true } }))
  vi.stubGlobal('QnNative', { postMessage: vi.fn() })
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = vi.fn(() => 'blob:https://localhost/report')
    static override revokeObjectURL = vi.fn()
  })
  useApp.setState({ activeId: 'pc', projects: [] })
  const state = viewer('/mnt/data/test.pdf')
  const file = { ...state.file!, content: btoa('%PDF-1.5'), encoding: 'base64' as const }
  const { host, root } = await mount({ ...state, file })
  try {
    expect(host.querySelector('iframe')?.src).toBe('blob:https://localhost/report')
    await act(() => useApp.setState({ viewer: { ...state, file: { ...file, truncated: true } } }))
    expect(host.querySelector('iframe')).toBeNull()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:https://localhost/report')
    expect(host.textContent).toContain('下载')
  } finally {
    await act(() => root.unmount())
  }
})

it('手机独立 Mermaid 文件可在预览和只读源码间切换，截断文件不送入渲染器', async () => {
  const preview = await import('@qn/codex-client/browser/mermaidPreview')
  const draw = vi.spyOn(preview, 'observeMermaid').mockImplementation((_element, _code, update) => {
    update('data:image/svg+xml,test')
    return () => {}
  })
  const state = viewer('/repo/test.mmd')
  const file = { ...state.file!, content: 'flowchart TD\n A-->B' }
  const { host, root } = await mount({ ...state, file })
  try {
    expect(host.querySelector('img[alt="Mermaid"]')).not.toBeNull()
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="查看源码"]')!.click())
    expect(host.querySelector('.qn-code')?.textContent).toContain('flowchart TD')
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="Mermaid 预览"]')!.click())
    expect(host.querySelector('img[alt="Mermaid"]')).not.toBeNull()
    draw.mockClear()
    await act(() => useApp.setState({ viewer: { ...state, file: { ...file, truncated: true } } }))
    expect(host.querySelector('.qn-code')).not.toBeNull()
    expect(draw).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
  }
})

it('VitePress 容器和 GitHub 提示显示为提示框', async () => {
  const state = viewer('/repo/doc.md')
  state.file!.content = '::: warning\n写操作**不会**再次确认。\n:::\n\n> [!TIP]\n> 先看预览'
  const { host, root } = await mount(state)
  try {
    const boxes = [...host.querySelectorAll<HTMLElement>('.qn-markdown-file .qn-callout')]
    expect(boxes.map((box) => box.dataset.kind)).toEqual(['warning', 'tip'])
    expect(boxes[0]!.querySelector('strong')?.textContent).toBe('不会')
    expect(host.querySelector('.qn-markdown-file')!.textContent).not.toMatch(/:::|\[!/)
  } finally {
    await act(() => root.unmount())
  }
})

it('长文件仅为首屏和目标块生成行，跨块复制按原文保留空行和换行', async () => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} })
  const state = viewer('/repo/log.txt', 4950)
  const lines = Array.from({ length: 5000 }, (_, i) => i % 9 ? 'line-' + i : '')
  const value = lines.join('\n')
  const { host, root } = await mount({ ...state, file: { ...state.file!, content: value, size: value.length, length: value.length } })
  document.body.append(host)
  try {
    expect(host.querySelectorAll('.qn-code-row').length).toBeLessThan(200)
    expect(host.querySelector('.qn-code-row-hit')?.getAttribute('data-line')).toBe('4950')
    const region = host.querySelector('.qn-code')!
    const range = document.createRange()
    range.setStart(region.querySelector('[data-index="67"] .qn-code-text')!.firstChild!, 2)
    range.setEnd(region.querySelector('.qn-code-plain')!.firstChild!, 5)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    const copy = new Event('copy', { bubbles: true, cancelable: true })
    const setData = vi.fn()
    Object.defineProperty(copy, 'clipboardData', { value: { setData } })
    region.dispatchEvent(copy)
    expect(setData).toHaveBeenCalledWith('text/plain', lines.slice(67, 72).join('\n').slice(2) + '\n\nlin')
  } finally {
    window.getSelection()?.removeAllRanges()
    await act(() => root.unmount())
    host.remove()
  }
})
