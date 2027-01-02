// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import * as backend from '../../lib/backend'
import { useCodex } from '../../store/codex'
import { useUi } from '../../store/ui'
import { TerminalConversationMenu } from './TerminalConversationMenu'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('未启用 SDK 时复制完整对话只读终端会话记录，不打开 SDK 对话', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }))
  const call = vi.spyOn(backend, 'call').mockResolvedValue({
    entries: [{ kind: 'user', id: 'u', text: '检查项目' }, { kind: 'assistant', id: 'a', text: '已完成' }], writable: true, revision: '0',
  })
  const ensureOpen = vi.spyOn(useCodex.getState(), 'ensureOpen')
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalConversationMenu targetId="host" agent="claude" termId="pty" sessionId="one" title={() => '报告'} />
    </TooltipProvider>))
    await act(() => host.querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent === '复制完整对话为 Markdown')!
    await act(() => item.click())
    await vi.waitFor(() => expect(useCodex.getState().notice).toBe('已复制完整对话 Markdown'))
    expect(writeText).toHaveBeenCalledWith('# 报告\n\n## 用户\n\n检查项目\n\n## Claude\n\n已完成\n')
    expect(call).toHaveBeenCalledExactlyOnceWith('server.req',
      { targetId: 'host', method: 'term.chatRead', params: { termId: 'pty', sessionId: 'one' } })
    expect(ensureOpen).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState({ notice: null })
  }
})

it('终端聊天可切换聊天宽度，侧聊不提供入口', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const chatWidth = useUi.getState().chatWidth
  useUi.setState({ chatWidth: 'default' })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const open = async (widthOptions: boolean) => {
    await act(() => root.render(<TooltipProvider>
      <TerminalConversationMenu key={String(widthOptions)} targetId="host" agent="claude" termId="pty" sessionId="one"
        title={() => '报告'} widthOptions={widthOptions} newShell={widthOptions ? vi.fn() : undefined} />
    </TooltipProvider>))
    await act(() => host.querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    return [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
  }
  try {
    const options = await open(true)
    expect(document.querySelector('[role="menu"]')?.textContent).toContain('新建终端')
    expect(options.map((node) => [node.textContent, node.getAttribute('aria-checked')])).toEqual([['默认', 'true'], ['宽屏', 'false'], ['全屏', 'false']])
    await act(() => options[1]!.click())
    expect(useUi.getState().chatWidth).toBe('wide')
    expect(await open(false)).toEqual([])
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain('新建终端')
    expect(document.querySelector('[role="menu"]')).toBeTruthy()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useUi.getState().setChatWidth(chatWidth)
    vi.unstubAllGlobals()
  }
})
