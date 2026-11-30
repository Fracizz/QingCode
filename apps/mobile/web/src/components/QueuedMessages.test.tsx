// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { QueuedSend } from '../queuedSends'
import { useApp } from '../store'
import { QueuedMessages } from './QueuedMessages'

it('行内只留引导、更多、移除，新会话入口在更多面板中且需确认后发送', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useApp.getState()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const prototype = HTMLDialogElement.prototype
  const methods = Object.getOwnPropertyDescriptors(prototype)
  Object.defineProperties(prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } },
  })
  const release = vi.fn()
  const send = vi.fn().mockResolvedValue(true)
  const message: QueuedSend = {
    id: 'message', text: '排队正文 /plan 继续 /review', annotations: [], delegate: false, overrides: {}, attachments: [
      { type: 'skill', name: 'review', path: '/review/SKILL.md' },
      { type: 'skill', name: 'plan', path: '/plan/SKILL.md' },
    ],
  }
  const skillOnly = { ...message, id: 'skill-only', text: '' }
  const plain = { ...message, id: 'plain', text: '/compact', attachments: [] }
  const compact = { ...plain, id: 'compact', compact: true }
  const key = (agent: string) => JSON.stringify(['desktop', 'local', agent, 'thread'])
  const button = (text: string) => [...host.querySelectorAll('button')].find((item) =>
    (item.getAttribute('aria-label') ?? item.textContent) === text)!
  try {
    await act(() => {
      useApp.setState({
        activeId: 'desktop', selectedTargetId: 'local', selectedAgent: 'codex', selectedThreadId: 'thread',
        eventsConnected: true, queuedSends: { [key('codex')]: [message, skillOnly, compact, plain], [key('claude')]: [message] },
        beginQueuedEdit: () => release, sendQueuedInNewThread: send,
      })
      root.render(<QueuedMessages running canSteer />)
    })
    const [body, skillPreview, compactPreview, plainPreview] = host.querySelectorAll('li p')
    expect(body?.textContent).toBe(message.text)
    expect(skillPreview?.textContent).toBe('/review /plan')
    expect(compactPreview!.querySelector('code.qn-inline-code')?.textContent).toBe('/compact')
    expect(compactPreview!.textContent).toBe('/compact')
    expect(compactPreview!.parentElement!.querySelectorAll('button')).toHaveLength(1)
    expect(plainPreview?.textContent).toBe('/compact')
    expect(plainPreview!.querySelector('code')).toBeNull()
    expect([...host.querySelectorAll('li button')].slice(0, 3)
      .map((item) => item.getAttribute('aria-label') ?? item.textContent))
      .toEqual(['引导', '更多操作', '移除排队消息 1'])
    await act(() => button('更多操作').click())
    expect(host.querySelector('dialog blockquote')?.textContent).toBe(message.text)
    expect([...host.querySelectorAll('dialog button')].map((item) => item.textContent))
      .toEqual(expect.arrayContaining(['引导', '插入']))
    await act(() => button('新对话开始').click())
    expect(host.querySelector('dialog')?.textContent).toContain('从空白对话开始')
    expect(host.querySelector('dialog')?.textContent).toContain(message.text)
    await act(() => button('取消').click())
    expect(release).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()

    await act(() => button('更多操作').click())
    await act(() => button('新对话继续').click())
    expect(host.querySelector('dialog')?.textContent).toContain('首轮仍在运行时使用已保存的内容')
    expect(send).not.toHaveBeenCalled()
    await act(() => button('在新对话发送').click())
    expect(release).toHaveBeenLastCalledWith(false)
    expect(send).toHaveBeenCalledExactlyOnceWith('message', 'continue')

    await act(() => useApp.setState({ selectedAgent: 'claude' }))
    expect(button('引导').disabled).toBe(true)
    await act(() => button('更多操作').click())
    const actionSheet = host.querySelector('dialog')!
    expect(actionSheet.textContent).toContain('技能或斜杠命令需在新一轮发送')
    expect(Array.from(actionSheet.querySelectorAll('button')).find((item) => item.textContent === '引导')?.disabled).toBe(true)
    await act(() => button('新对话继续').click())
    expect(host.querySelector('dialog')?.textContent).toContain('首轮仍在运行时使用已保存的内容')
    expect(button('在新对话发送').disabled).toBe(false)

    await act(() => button('在新对话发送').click())
    expect(host.querySelector('dialog')).toBeNull()
    expect(send).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenLastCalledWith('message', 'continue')

    await act(() => useApp.setState({ selectedAgent: 'codex' }))
    const skillOnlyMenu = host.querySelectorAll<HTMLButtonElement>('button[aria-label="更多操作"]')[1]!
    await act(() => skillOnlyMenu.click())
    await act(() => button('重新编辑').click())
    expect(host.querySelector('textarea')?.value).toBe('/review /plan')
    expect(button('保存').disabled).toBe(true)
    await act(() => button('取消').click())
  } finally {
    await act(() => root.unmount())
    for (const name of ['showModal', 'close']) {
      if (methods[name]) Object.defineProperty(prototype, name, methods[name])
      else Reflect.deleteProperty(prototype, name)
    }
    host.remove()
    useApp.setState(initial)
    vi.unstubAllGlobals()
  }
})
