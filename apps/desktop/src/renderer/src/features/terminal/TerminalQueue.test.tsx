// @vitest-environment jsdom
import type { TerminalChatController, TerminalChatState } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { TerminalQueue } from './TerminalQueue'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('排队消息可移到新终端对话或分支，带图片的消息不提供', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const replaceQueue = vi.fn(async () => true)
  const controller = { current: { replaceQueue } as unknown as TerminalChatController }
  const open = vi.fn()
  const state = {
    queueItems: [{ text: '另起一题', images: [] }, { text: '看图', images: ['/tmp/a.png'] }],
    queueVersion: 'v1', working: true, writable: true,
  } as unknown as TerminalChatState
  const more = (index: number) => host.querySelectorAll<HTMLButtonElement>('[aria-label="更多操作"]')[index]!
  const items = () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
  const openMenu = (index: number) => act(() => more(index).dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })))
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalQueue state={state} controller={controller} draft="" hasAttachments={false}
        setDraft={vi.fn()} disabled={false}
        newThread={{ modes: ['start', 'continue'], open }} />
    </TooltipProvider>))
    await openMenu(1)
    expect(items().map((item) => item.textContent)).not.toContain('新对话开始')
    await act(() => document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' })))
    await openMenu(0)
    expect(items().map((item) => item.textContent)).toEqual(expect.arrayContaining(['新对话开始', '新对话继续']))
    await act(() => items().find((item) => item.textContent === '新对话继续')!.click())
    expect(replaceQueue).toHaveBeenCalledWith([{ text: '看图', images: ['/tmp/a.png'] }], 'v1')
    expect(open).toHaveBeenCalledExactlyOnceWith('continue', '另起一题')
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

it('与主聊一致：标题只显示条数，运行中每条排队消息可引导或插入，带图片的不提供', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const sendQueued = vi.fn(async () => true)
  const controller = { current: { sendQueued } as unknown as TerminalChatController }
  const state = {
    queueItems: [{ text: '先看日志', images: [] }, { text: '看图', images: ['/tmp/a.png'] }],
    queueVersion: 'v1', working: true, writable: true, canQueue: true, canSteer: true, canInsert: false,
  } as unknown as TerminalChatState
  const buttons = (label: string) => [...host.querySelectorAll('button')].filter((button) => button.textContent === label)
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalQueue state={state} controller={controller} draft="" hasAttachments={false} setDraft={vi.fn()} disabled={false} />
    </TooltipProvider>))
    expect(host.querySelector('[role="status"]')).toBeNull()
    expect(buttons('继续排队')).toHaveLength(0)
    expect(buttons('引导')).toHaveLength(1)
    expect(buttons('插入')).toHaveLength(1)
    expect(buttons('插入')[0]!.disabled).toBe(true)
    await act(() => buttons('引导')[0]!.click())
    expect(sendQueued).toHaveBeenCalledExactlyOnceWith(0, 'steer')
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

it('与主聊一致：重新编辑交给输入框，编辑中的行只显示标记，其他行暂不可改', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onEdit = vi.fn()
  const controller = { current: {} as unknown as TerminalChatController }
  const state = {
    queueItems: [{ text: '第一条', images: [] }, { text: '第二条', images: [] }],
    queueVersion: 'v1', working: true, writable: true, queuePaused: true,
  } as unknown as TerminalChatState
  const view = (editing?: number) => root.render(<TooltipProvider>
    <TerminalQueue state={state} controller={controller} draft="" hasAttachments={false} setDraft={vi.fn()} disabled={false}
      editing={editing} onEdit={onEdit} />
  </TooltipProvider>)
  try {
    await act(() => view())
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })))
    await act(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === '重新编辑')!.click())
    expect(onEdit).toHaveBeenCalledExactlyOnceWith(0)
    expect(host.querySelector('textarea')).toBeNull()
    await act(() => view(0))
    expect(host.textContent).toContain('编辑中')
    expect(host.textContent).not.toContain('继续排队')
    expect(host.querySelectorAll('[aria-label="移除排队消息"]')).toHaveLength(1)
    expect(host.querySelector<HTMLButtonElement>('[aria-label="移除排队消息"]')!.disabled).toBe(true)
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})
