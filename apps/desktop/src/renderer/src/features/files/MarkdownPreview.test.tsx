// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { MarkdownPreview } from './MarkdownPreview'
import { markdownImagePath } from './MarkdownFileImage'
import { serverCall } from '../workspace/serverCall'
import { copyText } from '../../lib/clipboard'
import { closeBrowserPreview, useBrowserPreview } from '../../store/browserPreview'

vi.mock('../../lib/cn', () => ({ cn: (...classes: string[]) => classes.filter(Boolean).join(' ') }))
vi.mock('../../lib/clipboard', () => ({ copyText: vi.fn() }))
vi.mock('../workspace/serverCall', () => ({ onServerEvt: vi.fn(), serverCall: vi.fn() }))
vi.mock('radix-ui', () => {
  const childrenOnly = ({ children }: { children: ReactNode }) => children
  return { ContextMenu: { Root: childrenOnly, Trigger: childrenOnly } }
})
vi.mock('../../components/primitives', () => ({
  ContextMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ContextMenuItem: ({ children, disabled, onSelect }: { children: ReactNode; disabled?: boolean; onSelect: () => void }) =>
    <button disabled={disabled} onClick={onSelect}>{children}</button>,
  ContextMenuSeparator: () => <hr />,
}))

it('Markdown 目录在当前文件内跳转，网页链接默认预览并可用系统浏览器打开', async () => {
  const host = document.createElement('div')
  const other = document.createElement('h2')
  other.id = '安装-步骤-1'
  other.scrollIntoView = vi.fn()
  document.body.append(other, host)
  const root = createRoot(host)
  const openExternalLink = vi.fn(async () => true)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('qn', { browserPreview: {}, openExternalLink, requestPort: vi.fn() })
  try {
    const markdown = [
      '[跳转](#%E5%AE%89%E8%A3%85-%E6%AD%A5%E9%AA%A4-1) · [外部](https://example.com)',
      '## 安装 **步骤**',
      '## 安装 步骤',
    ].join('\n\n')
    await act(() => root.render(<MarkdownPreview content={markdown} targetId="local" cwd="/project"
      onAddReference={vi.fn()} onViewSource={vi.fn()} />))
    const headings = [...host.querySelectorAll('h2')]
    expect(headings.map((heading) => heading.id)).toEqual(['安装-步骤', '安装-步骤-1'])
    const destination = headings[1]!
    const scrollToHeading = vi.fn()
    destination.scrollIntoView = scrollToHeading
    const [anchor, external] = [...host.querySelectorAll('a')]
    expect(anchor?.target).toBe('')
    expect(external?.target).toBe('_blank')
    expect(anchor?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))).toBe(false)
    expect(destination.scrollIntoView).toHaveBeenCalledWith({ block: 'start' })
    expect(document.activeElement).toBe(destination)
    expect(other.scrollIntoView).not.toHaveBeenCalled()
    scrollToHeading.mockClear()
    await act(() => anchor!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })))
    const menuItem = (label: string) => [...host.querySelectorAll('button')].find((button) => button.textContent === label)!
    menuItem('跳转到标题').click()
    expect(destination.scrollIntoView).toHaveBeenCalledWith({ block: 'start' })
    menuItem('复制链接文字').click()
    expect(copyText).toHaveBeenLastCalledWith('跳转')
    expect(useBrowserPreview.getState().request).toBeNull()
    await act(() => external!.click())
    expect(useBrowserPreview.getState().request).toMatchObject({ targetId: 'local', initialUrl: 'https://example.com' })
    expect(openExternalLink).not.toHaveBeenCalled()
    await act(() => external!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })))
    await act(() => menuItem('在默认浏览器中打开').click())
    expect(openExternalLink).toHaveBeenCalledExactlyOnceWith('https://example.com')
  } finally {
    await act(() => root.unmount())
    closeBrowserPreview()
    host.remove()
    other.remove()
    vi.unstubAllGlobals()
  }
})

it('右键操作使用预览内的选区、链接和当前文档', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const onViewSource = vi.fn()
  const onAddReference = vi.fn(() => true)
  const markdown = '标题\n\n说明 [**示例**](./example.md)'
  const button = (label: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === label)
  const rightClick = (element: Element) => act(() => {
    element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  try {
    await act(() => root.render(<MarkdownPreview content={markdown} targetId="local" cwd="/project"
      referencePath="README.md" onAddReference={onAddReference} onViewSource={onViewSource} />))
    const linkText = host.querySelector('strong')!
    window.getSelection()!.selectAllChildren(linkText)
    await rightClick(linkText)
    window.getSelection()!.removeAllRanges()
    button('添加到对话')!.click()
    expect(onAddReference).toHaveBeenCalledExactlyOnceWith('README.md#L3')
    button('复制选中文字')!.click()
    expect(copyText).toHaveBeenLastCalledWith('示例')
    button('复制链接地址')!.click()
    expect(copyText).toHaveBeenLastCalledWith('./example.md')
    button('复制路径')!.click()
    expect(copyText).toHaveBeenLastCalledWith('/project/example.md')
    await rightClick(host.querySelector('p')!)
    expect(button('添加到对话')!.disabled).toBe(true)
    expect(button('复制选中文字')!.disabled).toBe(true)
    expect(button('复制链接地址')).toBeUndefined()
    expect(button('复制路径')).toBeUndefined()
    button('复制 Markdown 源码')!.click()
    expect(copyText).toHaveBeenLastCalledWith(markdown)
    button('查看源码')!.click()
    expect(onViewSource).toHaveBeenCalledOnce()
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('相对路径图片从文档所在目标机读取，刷新后更新，读取失败显示替代文字', async () => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const render = (revision: number) => act(() => root.render(<MarkdownPreview
    content={'[![截图](./docs/a%20b.png)](./docs/a%20b.png)\n\n![缺失](../none.png)'} targetId="ssh" cwd="/project" revision={revision}
    onAddReference={vi.fn()} onViewSource={vi.fn()} />))
  let content = 'AAAA'
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.mocked(serverCall).mockImplementation((async (_target: string, _method: string, params: { path: string }) => {
    if (params.path !== '/project/docs/a b.png') throw new Error('not found')
    return { path: params.path, content, encoding: 'base64', size: 3, truncated: false }
  }) as unknown as typeof serverCall)
  try {
    await render(1)
    expect(serverCall).toHaveBeenCalledWith('ssh', 'fs.read', { path: '/project/docs/a b.png', encoding: 'base64' })
    const image = host.querySelector('a img')!
    expect(image.getAttribute('src')).toBe('data:image/png;base64,AAAA')
    expect(host.textContent).toContain('缺失（图片加载失败）')
    // 图片外层有链接时，图片操作与链接操作同时提供。
    const labels = () => [...host.querySelectorAll('button')].map((button) => button.textContent)
    expect(labels()).not.toContain('复制图片')
    await act(() => image.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })))
    expect(labels()).toEqual(expect.arrayContaining(['复制图片', '图片另存为…', '复制路径', '打开文件']))
    content = 'BBBB'
    await render(2)
    expect(host.querySelector('a img')).toBe(image)
    expect(image.getAttribute('src')).toBe('data:image/png;base64,BBBB')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('只自动读取图片文件，不访问文档指定的其他网络主机', () => {
  expect(markdownImagePath('./docs/a.png', 'D:\\code\\app')).toBe('D:\\code\\app\\docs\\a.png')
  expect(markdownImagePath('../a.svg?raw=true', '/project/docs')).toBe('/project/a.svg')
  expect(markdownImagePath('.env', '/project')).toBeNull()
  expect(markdownImagePath('https://example.com/a.png', '/project')).toBeNull()
  for (const src of ['\\\\evil\\share\\a.png', '%5C%5Cevil%5Cshare%5Ca.png', 'file://evil/share/a.png']) {
    expect(markdownImagePath(src, 'D:\\code') ?? '').not.toMatch(/^[\\/]{2}/)
  }
  expect(markdownImagePath('a.png', '\\\\nas\\share\\docs')).toBe('\\\\nas\\share\\docs\\a.png')
})

it('表格、代码块、任务清单、元数据和内嵌 HTML 按文档排版，源码行号不变', async () => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const content = [
    '---', 'name: demo', '---', '',
    '| 场景 | 数量 |', '| --- | ---: |', '| 远程开发 | 3 |', '',
    '```bash', 'pnpm check', '```', '',
    '- [x] 完成', '- [ ] 待办 `code`', '',
    '<!-- 注释 -->', '<h1 align="center" onclick="bad()">QingCode</h1>', '',
    '<table>', '<tr><th align="center" colspan="2">合并</th></tr>', '<tr><td>a</td><td>b</td></tr>', '</table>', '',
    '<script>bad()</script>', '',
    '![内嵌](data:image/png;base64,AAAA) ![危险](data:text/html,bad)',
  ].join('\n')
  const error = vi.spyOn(console, 'error')
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  try {
    await act(() => root.render(<MarkdownPreview content={content} targetId="local" cwd="/project"
      onAddReference={vi.fn()} onViewSource={vi.fn()} />))
    const [table, htmlTable] = [...host.querySelectorAll('.qn-message-table-scroll > table')]
    expect(table?.getAttribute('data-qn-source-start')).toBe('5')
    expect(table?.querySelector('td:last-child')?.getAttribute('style')).toContain('right')
    const [meta, code] = [...host.querySelectorAll('pre.qn-pre')]
    expect(meta?.textContent).toBe('name: demo')
    expect(host.querySelector('h2')).toBeNull()
    expect(code?.textContent).toBe('pnpm check')
    expect(code?.closest('[data-qn-source-start]')?.getAttribute('data-qn-source-start')).toBe('9')
    expect([...host.querySelectorAll('[role="checkbox"]')].map((box) => box.getAttribute('aria-checked'))).toEqual(['true', 'false'])
    expect(host.querySelector('input')).toBeNull()
    expect(host.querySelector('li code.qn-inline-code')?.textContent).toBe('code')
    const heading = host.querySelector('h1[align="center"]')
    expect(heading?.textContent).toBe('QingCode')
    expect(heading?.getAttribute('data-qn-source-start')).toBe('17')
    const merged = htmlTable?.querySelector('th')
    expect(merged?.getAttribute('colspan')).toBe('2')
    expect(merged?.getAttribute('style')).toContain('center')
    expect([...host.querySelectorAll('img')].map((image) => image.getAttribute('src'))).toEqual(['data:image/png;base64,AAAA'])
    expect(htmlTable?.querySelector(':scope > span, tbody > span, tr > span')).toBeNull()
    expect(host.textContent).not.toMatch(/注释|bad\(\)|<h1/)
    expect(error).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    error.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('VitePress 容器和 GitHub 提示显示为提示框，正文按 Markdown 渲染', async () => {
  const host = document.createElement('div')
  const root = createRoot(host)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const content = [
    '前文', '::: warning', '写操作**不会**再次确认。', ':::', '后文', '',
    '::: tip 步骤', '- 一', '- 二', ':::', '',
    '::: info', '| a | b |', '| - | - |', '| 1 | 2 |', ':::', '',
    '::: details 更多', '::: danger', '<b>内层</b>', ':::', ':::', '',
    '> [!CAUTION]', '> 会覆盖目标库', '', '> 普通引用',
  ].join('\n')
  try {
    await act(() => root.render(<MarkdownPreview content={content} targetId="local" cwd="/project"
      onAddReference={vi.fn()} onViewSource={vi.fn()} />))
    const boxes = [...host.querySelectorAll<HTMLElement>('.qn-callout')]
    expect(boxes.map((box) => box.dataset.kind)).toEqual(['warning', 'tip', 'note', 'details', 'danger', 'danger'])
    expect(boxes.map((box) => box.querySelector('.qn-callout-title')?.textContent))
      .toEqual(['警告', '步骤', '说明', '更多', '危险', '危险'])
    expect(boxes[0]!.querySelector('strong')?.textContent).toBe('不会')
    expect(boxes[0]!.textContent).not.toContain('后文')
    expect([boxes[0]!.dataset.qnSourceStart, boxes[0]!.dataset.qnSourceEnd]).toEqual(['2', '4'])
    expect(boxes[1]!.querySelectorAll('li')).toHaveLength(2)
    expect(boxes[2]!.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(boxes[3]!.tagName).toBe('DETAILS')
    expect(boxes[3]!.contains(boxes[4]!)).toBe(true)
    expect(boxes[4]!.querySelector('b')?.textContent).toBe('内层')
    expect(boxes[5]!.textContent.trim()).toBe('危险会覆盖目标库')
    expect(host.querySelectorAll('blockquote')).toHaveLength(1)
    expect(host.textContent).not.toMatch(/:::|\[!|qn-callout/)
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
