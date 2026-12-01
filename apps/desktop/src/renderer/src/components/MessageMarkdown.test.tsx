// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { subscribeOpen } from '../features/workspace/openers'
import { serverCall } from '../features/workspace/serverCall'
import * as clipboard from '../lib/clipboard'
import { ReplyMarkdown } from './MessageMarkdown'
import { useMessageFileContext } from './useMessageFileContext'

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
  host.remove()
  vi.restoreAllMocks()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

it('回复链接的右键菜单可打开网页、复制原地址和复制目标机路径', async () => {
  const url = 'https://example.com/docs?q=one%20two#start'
  const openExternalLink = vi.fn(async () => true)
  vi.stubGlobal('qn', { openExternalLink, requestPort: vi.fn() })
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
    await act(() => web!.click())
    expect(openExternalLink).toHaveBeenCalledTimes(2)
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
      kind: 'file', targetId: 'ssh-target', path: '/workspace/src/a.ts', line: 42, column: 3,
    })
    await rightClick(host.querySelector('code button')!)
    await select('复制路径')
    expect(copy).toHaveBeenLastCalledWith('/workspace/src/b.ts')
  } finally {
    unsubscribe()
  }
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
