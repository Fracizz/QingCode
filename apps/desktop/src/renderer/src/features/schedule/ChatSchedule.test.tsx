// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LOCAL_TARGET } from '../../../../shared/backendApi'
import { ChatPanel } from '../../components/ChatPanel'
import { TooltipProvider } from '../../components/primitives'
import { SideChat } from '../../components/SideChat'
import * as backend from '../../lib/backend'
import { useCodex } from '../../store/codex'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'

// 与 SendQueue 等同级组件重复 key 时，React 切换对话会漏删旧按钮，越切越多。
it.each(['主聊', '侧聊'])('%s打字和切换对话不新增定时发送行，右键发送才可新建', async (panel) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const projects = useProjects.getState()
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  const call = vi.spyOn(backend, 'call').mockImplementation(async (_method, params) => {
    const method = params && 'method' in params ? params.method : undefined
    if (method === 'schedule.capabilities') return { once: true }
    if (method === 'schedule.list') return []
    if (method === 'schedule.continuation.get') return null
    throw new backend.BackendCallError('unavailable', '测试未提供此接口')
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const scheduleButtons = () => [...host.querySelectorAll('button')].filter((button) => button.textContent === '定时发送')
  const typeDraft = (value: string) => act(async () => {
    const area = host.querySelector('.qn-vt-composer textarea')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, value)
    area.dispatchEvent(new InputEvent('input', { bubbles: true }))
  })
  try {
    useTargets.setState({ targets: [LOCAL_TARGET], states: { local: { id: 'local', state: 'ready' } } })
    useProjects.setState({
      targetId: 'local', selectedId: 'work',
      projects: [{ id: 'work', targetId: 'local', name: '项目', path: '/work', trusted: true, lastOpenedAt: 0 }],
    })
    useCodex.setState({ currentTargetId: 'local', currentAgent: 'codex', currentThreadId: 'chat-0', currentCwd: '/work', sideChats: {}, activeSides: {} })
    let switchTo: (index: number) => void
    if (panel === '主聊') {
      switchTo = (index) => useCodex.setState({ currentThreadId: `chat-${index}` })
    } else {
      useCodex.getState().openSideChat()
      const [key, side] = Object.entries(useCodex.getState().sideChats)[0]!
      switchTo = (index) => useCodex.setState({ sideChats: { [key]: { ...side, forked: true, threadId: `side-${index}` } } })
      switchTo(0)
    }
    await act(async () => root.render(<TooltipProvider>
      {panel === '主聊' ? <ChatPanel onConnect={() => {}} onAddTarget={() => {}} /> : <SideChat />}
    </TooltipProvider>))
    expect(scheduleButtons()).toHaveLength(0)
    await typeDraft('   \n')
    expect(scheduleButtons()).toHaveLength(0)
    const sendButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!
    const rows = () => host.querySelector('[data-chat-input-area]')!.firstElementChild!.childElementCount
    const before = rows()
    await typeDraft('明早继续')
    expect(scheduleButtons()).toHaveLength(0)
    expect(rows()).toBe(before)
    expect(sendButton().getAttribute('aria-haspopup')).toBe('menu')
    for (const index of [1, 2, 0]) {
      await act(async () => switchTo(index))
      await typeDraft(`草稿 ${index}`)
      expect(scheduleButtons()).toHaveLength(0)
      expect(rows()).toBe(before)
    }
    await act(async () => {
      sendButton().dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true }))
    })
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].filter((item) => item.textContent === '定时发送')
    expect(items).toHaveLength(1)
    await act(async () => { items[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await typeDraft('')
    expect(scheduleButtons()).toHaveLength(0)
    expect(sendButton().hasAttribute('aria-haspopup')).toBe(false)
    expect(consoleError.mock.calls.filter(([message]) => String(message).includes('same key'))).toEqual([])
  } finally {
    await act(() => root.unmount())
    host.remove()
    call.mockRestore()
    consoleError.mockRestore()
    useCodex.setState(codex, true)
    useTargets.setState(targets, true)
    useProjects.setState(projects, true)
    vi.unstubAllGlobals()
  }
})
