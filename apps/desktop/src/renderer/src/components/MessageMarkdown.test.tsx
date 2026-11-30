// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { serverCall } from '../features/workspace/serverCall'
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
  vi.resetAllMocks()
  vi.unstubAllGlobals()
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
