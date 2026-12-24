// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { defaultAppSettings, mergeAppSettings } from '../features/settings/settingsModel'
import { useSettings } from '../features/settings/settingsStore'
import { useTerminalDock } from '../features/terminal/dockState'
import { useCodex } from '../store/codex'
import { useTargets } from '../store/targets'
import { ChatPanel } from './ChatPanel'
import { TooltipProvider } from './primitives'
import { Sidebar } from './shell/Sidebar'

vi.mock('../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/backend')>(),
  call: vi.fn(async () => undefined),
  on: () => () => {},
  onBackendRestart: () => () => {},
}))

it('选择终端聊天后，项目欢迎页和侧栏新对话都启动 Claude 终端聊天，不选未安装的 Pi', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const openNew = vi.spyOn(useTerminalDock.getState(), 'openNew').mockImplementation(() => {})
  const targetId = 'win-dev'
  const cwd = 'D:\\code\\project'
  const settings = mergeAppSettings(defaultAppSettings(), {
    defaultAgents: { [targetId]: 'claude' },
    agents: { [targetId]: { codex: { enabled: false }, claude: { terminalView: 'chat' } } },
  })
  const chat = useCodex.getState
  const stop = chat().init()
  const noop = () => {}
  try {
    useTargets.setState({ states: { [targetId]: { id: targetId, state: 'ready' } } })
    chat().setContext(targetId, cwd)
    expect(chat().currentAgent).toBe('codex')
    useSettings.setState({ settings, loaded: true })
    expect(chat().currentAgent).toBe('claude')
    useCodex.setState({ agents: { [targetId]: {
      codex: { state: 'unavailable' }, claude: { state: 'ready' }, pi: { state: 'unavailable' },
    } } })
    chat().setContext(targetId, cwd)
    expect(chat().currentAgent).toBe('claude')
    chat().startDraft()
    expect(chat().currentAgent).toBe('claude')
    await expect(chat().send('test')).resolves.toBe(false)
    expect(chat().error).toContain('终端')
    chat().clearError()
    await act(() => root.render(<TooltipProvider>
      <Sidebar onMobile={noop} onRemoteConnections={noop} onSettings={noop}
        onAdd={noop} onAddProject={noop} onEdit={noop} onSelect={noop} onConnect={noop} onDisconnect={noop} onForgetSecret={noop} />
      <ChatPanel onConnect={noop} onAddTarget={noop} />
    </TooltipProvider>))
    const picker = () => host.querySelector<HTMLButtonElement>('button[aria-label="选择 Agent"]')!
    expect(picker().textContent).toBe('Claude')
    const input = () => host.querySelector<HTMLTextAreaElement>('main textarea')!
    const type = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), value)
      input().dispatchEvent(new Event('input', { bubbles: true }))
    })
    const send = () => host.querySelector<HTMLButtonElement>('main button[aria-label="发送"]')!
    // 与普通对话相同的输入框，权限只能在终端启动后切换。
    expect(input().placeholder).toContain('和 Claude 一起工作')
    expect(host.querySelector('main button[aria-label="添加附件"]')).not.toBeNull()
    expect(send().disabled).toBe(true)
    expect(openNew).not.toHaveBeenCalled()
    await act(() => picker().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    const claude = items.find((item) => item.textContent?.startsWith('Claude'))!
    const pi = items.find((item) => item.textContent?.startsWith('Pi'))!
    expect(claude.textContent).toContain('默认')
    expect(claude.querySelector('.lucide-check')).not.toBeNull()
    expect(pi.getAttribute('aria-disabled')).toBe('true')
    expect(pi.querySelector('.lucide-check')).toBeNull()
    await act(() => claude.click())
    const newChat = [...host.querySelectorAll('aside button')].find((button) => button.textContent?.startsWith('新对话')) as HTMLButtonElement
    expect(newChat.hasAttribute('aria-current')).toBe(false)
    expect(newChat.classList.contains('bg-qn-nav-selected')).toBe(false)
    expect(newChat.classList.contains('hover:bg-qn-hover')).toBe(true)
    await act(() => newChat.click())
    const request = { targetId, cwd, agent: { kind: 'claude', newChat: true } }
    expect(openNew.mock.calls).toEqual([[request], [request]])

    // 首条消息随新终端启动，终端接收后才清空草稿，启动失败时原文仍在。
    await type('修复登录问题')
    await act(async () => send().click())
    const sent = openNew.mock.calls[2]![0]
    expect(sent).toEqual({ ...request, firstMessage: { draft: { text: '修复登录问题', files: [] }, onAccepted: expect.any(Function) } })
    expect(input().value).toBe('修复登录问题')
    await act(() => sent.firstMessage!.onAccepted())
    expect(input().value).toBe('')

    // 偏好原始终端时没有聊天界面接收消息，仍只提供启动按钮。
    await act(() => useSettings.setState({ settings: mergeAppSettings(settings, { agents: { [targetId]: { claude: { terminalView: 'terminal' } } } }) }))
    expect(input()).toBeNull()
    const start = [...host.querySelectorAll('main button')].find((button) => button.textContent === '开始对话') as HTMLButtonElement
    await act(() => start.click())
    expect(openNew).toHaveBeenLastCalledWith({ targetId, cwd, agent: { kind: 'claude' } })
    await act(() => useSettings.setState({ settings }))

    // Pi 装好后允许手选。回到项目欢迎页时，保留此前在普通对话中输入的内容。
    await act(() => useCodex.setState({ agents: { [targetId]: {
      codex: { state: 'unavailable' }, claude: { state: 'ready' }, pi: { state: 'ready' },
    } } }))
    await act(() => chat().setDraftAgent('pi'))
    expect(picker().textContent).toBe('Pi')
    await type('保留这段文字')
    await act(() => chat().startDraft())
    expect(picker().textContent).toBe('Claude')
    expect(input().value).toBe('保留这段文字')
    await act(() => chat().setDraftAgent('pi'))
    expect(host.querySelector<HTMLTextAreaElement>('main textarea')?.value).toBe('保留这段文字')
    await act(() => chat().startDraft())

    const sdk = mergeAppSettings(settings, { agents: { [targetId]: { claude: { terminalView: 'sdk' } } } })
    await act(() => useSettings.setState({ settings: sdk }))
    expect(picker().textContent).toBe('Claude')
    expect(host.querySelector('main textarea')).not.toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    stop()
    openNew.mockRestore()
    vi.unstubAllGlobals()
  }
})
