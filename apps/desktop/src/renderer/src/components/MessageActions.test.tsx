// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import * as imageClipboard from '../features/composer/imageClipboard'
import * as clipboard from '../lib/clipboard'
import * as messageImage from '../lib/messageImage'
import { MessageItem } from './MessageItem'
import { MessageActions } from './MessageActions'
import { TooltipProvider } from './primitives'

it('shows reply translation progress in the action row and replaces it with the language toggle', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const item = { kind: 'agent', id: 'answer', text: 'Done', streaming: false } as const
  const copy = () => host.querySelector('button[aria-label="复制 Markdown 原文"]')!
  try {
    await act(() => root.render(<TooltipProvider>
      <MessageItem item={{ ...item, translationStatus: 'pending' }} />
    </TooltipProvider>))
    const status = copy().nextElementSibling
    expect(status?.getAttribute('role')).toBe('status')
    expect(status?.textContent).toBe('正在翻译…')
    expect(status?.parentElement?.previousElementSibling?.textContent).toBe('Done')

    await act(() => root.render(<TooltipProvider>
      <MessageItem item={{ ...item, replyTranslation: '完成' }} />
    </TooltipProvider>))
    expect(copy().nextElementSibling?.getAttribute('aria-label')).toBe('查看原文')
    expect(host.querySelector('.qn-markdown')?.textContent).toBe('完成')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('复制失败保留复制图标并显示错误，重试成功后显示勾选', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const copy = vi.spyOn(clipboard, 'copyText').mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><MessageActions markdown="**原文**" /></TooltipProvider>))
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="复制 Markdown 原文"]')!
    const feedback = host.querySelector('[role="status"]')!
    await act(async () => button.click())
    expect(feedback.textContent).toBe('复制失败')
    expect(feedback.classList.contains('text-qn-danger')).toBe(true)
    expect(button.querySelector('.lucide-copy')).not.toBeNull()
    await act(async () => button.click())
    expect(feedback.textContent).toBe('已复制')
    expect(button.querySelector('.lucide-check')).not.toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    copy.mockRestore()
    vi.unstubAllGlobals()
  }
})

it.each(['claude-opus-5-5', 'gpt-5.4', 'pi-model'])('%s 的回复可复制为图片，过长时说明原因', async (model) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const png = new Blob(['png'], { type: 'image/png' })
  const render = vi.spyOn(messageImage, 'renderMessageImage').mockResolvedValueOnce(png)
    .mockRejectedValueOnce(new messageImage.MessageImageTooLongError('回复过长，无法生成图片'))
  const copied: Blob[] = []
  const copy = vi.spyOn(imageClipboard, 'copyPng').mockImplementation(async (create) => {
    try { copied.push(await create()); return true } catch { return false }
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const copyAsImage = async () => {
    await act(() => host.querySelector('button[aria-label="更多操作"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    await act(async () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .find((item) => item.textContent === '复制为图片')!.click())
  }
  const status = () => host.querySelector('[role="status"]')!.textContent
  try {
    await act(() => root.render(<TooltipProvider><MessageItem item={{
      kind: 'agent', id: 'answer', text: '**已完成**', streaming: false, model,
    }} /></TooltipProvider>))
    await copyAsImage()
    await act(() => vi.waitFor(() => expect(status()).toBe('已复制图片')))
    expect(copied).toEqual([png])
    expect(render.mock.calls[0]![0].classList.contains('qn-markdown')).toBe(true)
    await copyAsImage()
    await act(() => vi.waitFor(() => expect(status()).toBe('回复过长，无法生成图片')))
  } finally {
    await act(() => root.unmount())
    host.remove()
    render.mockRestore()
    copy.mockRestore()
    vi.unstubAllGlobals()
  }
})

it.each([
  ['claude-opus-5-5', 'Opus 5.5'], ['claude-sonnet-4-6[1m]', 'Sonnet 4.6 (1M)'], ['gpt-5.4', 'gpt-5.4'],
])('已完成回复只在更多操作里显示该条消息的模型 %s', async (model, label) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><MessageItem item={{
      kind: 'agent', id: 'answer', text: '已完成', streaming: false, model,
    }} /></TooltipProvider>))
    expect(host.textContent).toBe('已完成')
    await act(() => host.querySelector('button[aria-label="更多操作"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    expect(document.querySelector('[role="menu"]')?.textContent).toContain(`回复模型：${label}`)
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
