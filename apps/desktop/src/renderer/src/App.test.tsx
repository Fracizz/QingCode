// @vitest-environment jsdom
import { act, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { CodexRpc } from '@qn/codex-client'
import { encodeDirectCode } from '@qn/protocol'
import { LOCAL_TARGET, type DirectTarget, type Project, type SshTarget } from '../../shared/backendApi'
import type { BrowserPreviewApi, BrowserPreviewEvent } from '../../shared/browserPreview'
import { sshNodeInstallHint } from '../../shared/sshNodeInstall'
import App from './App'
import { tooltipDelay } from './components/primitives'
import { useFiles } from './features/files'
import { createTab } from './features/files/filesModel'
import { useSettings, useSettingsDialog } from './features/settings'
import { BackendCallError, call } from './lib/backend'
import { sessionKey } from './lib/agents'
import { BackendCodexTransport } from './lib/codexTransport'
import { openBrowserPreview, useBrowserPreview } from './store/browserPreview'
import { currentSideChat, useCodex } from './store/codex'
import { useDock } from './store/dock'
import { useProjectTrust } from './store/projectTrust'
import { projectListOf, useProjects } from './store/projects'
import { useTargets } from './store/targets'
import { currentTerminalScope, useTerminalDock } from './features/terminal/dockState'
import { openBrowserPreviewLink } from './lib/browserPreview'
import { useUi } from './store/ui'
import { AGENT_CAPABILITIES } from '@qn/codex-client'
// Claude 已只在终端运行（chat=false）。本文件借 Claude 的能力组合覆盖 Codex、pi 仍在用的通用对话机制，这里临时恢复对话能力；Claude 的终端入口见 agentConversation.test.ts。
;(AGENT_CAPABILITIES.claude as { chat: boolean }).chat = true

vi.mock('./lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('./lib/backend')>(),
  call: vi.fn(async (method: string, params?: { method?: string }) => {
    if (method === 'projects.list') return []
    if (method === 'server.req' && params?.method === 'fs.home') return { path: '/projects' }
    if (method === 'server.req' && params?.method === 'fs.list') return { path: '/projects', entries: [] }
    return undefined
  }),
}))

// 主区对话会记到本机，下一个用例渲染 App 时不应把它当作重启前的对话。
afterEach(() => localStorage.removeItem('qn-last-conversation'))

it('阻止桌面整页全选，保留文本输入框和终端的按键处理', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalTargets = useTargets.getState()
  const originalCodex = useCodex.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const controls = document.body.appendChild(document.createElement('div'))
  const search = controls.appendChild(document.createElement('input'))
  search.type = 'search'
  const checkbox = controls.appendChild(document.createElement('input'))
  checkbox.type = 'checkbox'
  const terminal = controls.appendChild(document.createElement('div'))
  terminal.dataset.terminalInput = ''
  const press = async (target: HTMLElement, keys: KeyboardEventInit) => {
    const event = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true, ...keys })
    await act(() => target.dispatchEvent(event))
    return event.defaultPrevented
  }
  try {
    useTargets.setState({ targets: [LOCAL_TARGET], loaded: true, selectedId: 'local', load: async () => {}, connectOnStartup: vi.fn() })
    await act(() => root.render(<App />))
    const composer = host.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')!
    expect(composer).not.toBeNull()
    expect(await press(document.body, { ctrlKey: true })).toBe(true)
    expect(await press(checkbox, { metaKey: true })).toBe(true)
    expect(await press(document.body, { ctrlKey: true, altKey: true })).toBe(false)
    expect(await press(composer, { ctrlKey: true })).toBe(false)
    expect(await press(search, { metaKey: true })).toBe(false)
    expect(await press(terminal, { ctrlKey: true })).toBe(false)
  } finally {
    await act(() => root.unmount())
    host.remove()
    controls.remove()
    useTargets.setState(originalTargets, true)
    useCodex.setState(originalCodex, true)
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('%s 划词打开侧聊时按工作区分配宽度，并能从浏览器面板切回侧聊', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalCodex = useCodex.getState()
  const originalTargets = useTargets.getState()
  const originalPreview = useBrowserPreview.getState()
  const originalView = useDock.getState().view
  const getClientRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [new DOMRect(40, 100, 140, 20)] })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const key = sessionKey('local', agent)
  const transport = new BackendCodexTransport('local')
  const rpc = new CodexRpc(transport)
  const selectQuote = async () => {
    const item = host.querySelector<HTMLElement>('main [data-chat-item="reply"]')!
    for (let element: HTMLElement | null = item; element && !element.matches('.qn-chat-selection'); element = element.parentElement) {
      element.style.overflowX = element.style.overflowY = 'visible'
    }
    const range = document.createRange()
    range.selectNodeContents(item)
    await act(() => {
      document.getSelection()!.removeAllRanges()
      document.getSelection()!.addRange(range)
      item.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })
    const action = [...host.querySelectorAll<HTMLButtonElement>('[data-qn-selection] button')]
      .find((button) => button.textContent?.trim() === '在侧边聊天中提问')
    expect(action).toBeDefined()
    await act(() => action!.click())
  }
  try {
    useTargets.setState({ targets: [LOCAL_TARGET], loaded: true, selectedId: 'local', load: async () => {}, connectOnStartup: vi.fn() })
    useCodex.setState({ currentTargetId: 'local', currentAgent: agent, currentThreadId: 'parent', currentCwd: '/project',
      sideChats: {}, sessions: { [key]: {
        key, targetId: 'local', agent, rpc, transport, threadsAwaitingResume: new Set(),
        opened: false, openedConfig: null, opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
        state: { threads: { parent: { id: 'parent', status: 'idle', activeTurnId: null, pendingApprovals: [],
          items: [{ id: 'reply', kind: 'agent', text: '要追问的内容', streaming: false }] } } },
      } },
    })
    await act(async () => { root.render(<App />) })
    const workspace = host.querySelector('.qn-vt-content')!
    const messages = host.querySelector('main .qn-chat-selection')!
    Object.defineProperty(workspace, 'clientWidth', { value: 1040 })
    Object.defineProperties(messages, { clientWidth: { value: 480 }, clientHeight: { value: 300 } })
    await selectQuote()
    await act(async () => { await import('./components/SideChat') })
    const side = host.querySelector<HTMLElement>('aside[aria-label="侧边对话"]')!
    expect(side.style.width).toBe('600px')
    const handle = side.querySelector('[role="separator"]')!
    // 拉到最宽时仍为主聊保留 384 px。
    expect(handle.getAttribute('aria-valuemax')).toBe('656')
    await act(() => handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })))
    expect(side.style.width).toBe('656px')
    expect(side.parentElement).toBe(workspace)
    expect(side.querySelector('[aria-label="引用上下文"]')?.textContent).toContain('要追问的内容')

    await act(() => useCodex.getState().setSideDraft('保留的草稿'))
    const collapse = side.querySelector<HTMLButtonElement>('button[aria-label="收起侧边对话"]')!
    const expand = () => host.querySelector<HTMLButtonElement>('main button[aria-label="展开侧边对话"]')
    expect(host.querySelectorAll('button[aria-label="收起侧边对话"]')).toHaveLength(1)
    expect(expand()).toBeNull()
    await act(() => collapse.click())
    expect(host.querySelector('button[aria-label="收起侧边对话"]')).toBeNull()
    expect(expand()?.getAttribute('aria-expanded')).toBe('false')
    expect(currentSideChat(useCodex.getState())).toMatchObject({ open: false, draft: '保留的草稿' })
    await act(() => expand()!.click())
    expect(expand()).toBeNull()
    const reopenedSide = host.querySelector<HTMLElement>('aside[aria-label="侧边对话"]')!
    expect(reopenedSide.style.width).toBe('656px')
    await act(async () => {
      openBrowserPreview('local', '/project')
      await import('./features/browserPreview')
    })
    expect(reopenedSide.classList.contains('hidden')).toBe(true)
    expect(expand()).not.toBeNull()
    await selectQuote()
    expect(useDock.getState().view).toBe('chat')
    expect(host.querySelector('aside[aria-label="侧边对话"]')).toBe(reopenedSide)
    expect(reopenedSide.classList.contains('hidden')).toBe(false)
    expect(expand()).toBeNull()
    expect(reopenedSide.querySelector<HTMLTextAreaElement>('.qn-composer-editor textarea')?.value).toBe('保留的草稿')
    expect(reopenedSide.querySelector('[aria-label="引用上下文"]')?.children).toHaveLength(2)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(originalCodex, true)
    useTargets.setState(originalTargets, true)
    useBrowserPreview.setState(originalPreview, true)
    useDock.setState({ view: originalView })
    if (getClientRects) Object.defineProperty(Range.prototype, 'getClientRects', getClientRects)
    else Reflect.deleteProperty(Range.prototype, 'getClientRects')
    vi.unstubAllGlobals()
  }
})

it('从标题栏选择、收起并按当前工作区与会话恢复右侧面板', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const previousScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  const originalCodex = useCodex.getState()
  const originalTargets = useTargets.getState()
  const originalFiles = useFiles.getState()
  const originalPreview = useBrowserPreview.getState()
  const originalDock = useDock.getState()
  const savedDock = localStorage.getItem('qn-dock')
  const addressKeys = ['qn.browser.address-history', 'qn.browser.workspace-addresses']
  const savedAddresses = addressKeys.map((key) => localStorage.getItem(key))
  let notify!: (event: BrowserPreviewEvent) => void
  const browserPreview: BrowserPreviewApi = {
    open: vi.fn(async () => true), openDocument: vi.fn(async () => true), setBounds: vi.fn(async () => {}), goBack: vi.fn(async () => {}), goForward: vi.fn(async () => {}), reload: vi.fn(async () => {}),
    zoom: vi.fn(async () => {}), setSelecting: vi.fn(async () => true), setMarkers: vi.fn(async () => {}), close: vi.fn(async () => {}),
    onEvent: (listener) => { notify = listener; return () => {} },
  }
  vi.stubGlobal('qn', { browserPreview, requestPort: vi.fn(), version: async () => '0.0.0', setTheme: vi.fn() })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const toggle = () => host.querySelector<HTMLButtonElement>('#qn-right-panel-toggle')!
  const arrow = () => host.querySelector<HTMLButtonElement>('[aria-label="右侧面板菜单"]')!
  const pinned = () => host.querySelector('[role="group"][aria-label="固定的面板"]')
  const item = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')]
    .find((element) => element.textContent?.startsWith(label))!
  const openMenu = () => act(() => arrow().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
  const select = (label: string) => act(() => item(label).click())
  const dismissMenu = () => act(() => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  try {
    for (const key of addressKeys) localStorage.removeItem(key)
    useTargets.setState({ targets: [LOCAL_TARGET], loaded: true, selectedId: 'local', load: async () => {}, connectOnStartup: vi.fn() })
    useCodex.setState({ currentTargetId: 'local', currentAgent: 'pi', currentThreadId: 'parent', currentCwd: '/project', sideChats: {} })
    useDock.setState({ view: 'chat', tool: null, pinned: ['preview'] })
    const tab = createTab({ kind: 'file', targetId: 'local', path: '/project/notes.txt' }, 'file')
    useFiles.setState({ tabs: [tab], activeId: tab.id, open: false })
    await act(() => root.render(<App />))

    expect(toggle().getAttribute('aria-label')).toBe('选择右侧面板')
    // 没有可恢复的布局时，图标直接展开工具列的选择页，不弹菜单。
    await act(() => { toggle().focus(); toggle().click() })
    const picker = () => host.querySelector<HTMLElement>('[role="group"][aria-label="选择面板"]')
    const pick = (label: string) => [...picker()!.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.startsWith(label))!
    expect(picker()).not.toBeNull()
    expect(document.querySelector('[role="menuitemcheckbox"]')).toBeNull()
    expect(arrow().getAttribute('data-state')).toBe('closed')
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    expect(useDock.getState()).toMatchObject({ picker: true, tool: null })
    expect(document.activeElement).toBe(pick('浏览器'))
    expect(picker()!.textContent).toContain('目标未连接')
    expect(pick('搜索').disabled).toBe(true)
    expect(pick('定时任务').disabled).toBe(false)
    await act(() => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    expect(document.activeElement).toBe(pick('定时任务'))
    await act(() => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(picker()).toBeNull()
    expect(useDock.getState().picker).toBe(false)
    expect(document.activeElement).toBe(toggle())
    expect(toggle().getAttribute('aria-label')).toBe('选择右侧面板')

    await act(() => toggle().click())
    await act(() => pick('已打开的文件').click())
    expect(picker()).toBeNull()
    expect(useFiles.getState().open).toBe(true)

    await openMenu()
    await select('搜索')
    await openMenu()
    expect(item('搜索').getAttribute('aria-checked')).toBe('true')
    expect(item('已打开的文件').getAttribute('aria-checked')).toBe('true')
    await dismissMenu()
    await openMenu()
    await select('侧边对话')
    await act(() => useCodex.getState().setSideDraft('侧聊草稿'))
    expect(useDock.getState().tool).toBe('search')
    expect(useFiles.getState().open).toBe(true)
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    await act(() => toggle().click())
    expect(useDock.getState().tool).toBeNull()
    expect(useFiles.getState()).toMatchObject({ open: false, tabs: [tab] })
    expect(currentSideChat(useCodex.getState())).toMatchObject({ open: false, draft: '侧聊草稿' })
    await act(() => useCodex.setState({ currentThreadId: 'another-thread' }))
    await act(() => toggle().click())
    expect(useDock.getState().tool).toBe('search')
    expect(useFiles.getState().open).toBe(true)
    expect(currentSideChat(useCodex.getState())).toBeUndefined()

    const browserButton = () => host.querySelector<HTMLButtonElement>('[role="toolbar"][aria-label="右侧面板"] button[aria-label="浏览器"]')!
    expect(pinned()).toBeNull()
    await act(() => browserButton().click())
    await act(async () => { await import('./features/browserPreview') })
    expect(useDock.getState()).toMatchObject({ view: 'preview', tool: 'search' })
    expect(pinned()).toBeNull()
    expect(document.activeElement?.getAttribute('aria-label')).toBe('网页地址')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="关闭浏览器"]')!.click())
    expect(useDock.getState()).toMatchObject({ view: 'chat', tool: 'search' })
    expect(browserButton().disabled).toBe(false)

    await openMenu()
    await select('浏览器')
    await act(async () => { await import('./features/browserPreview') })
    const address = host.querySelector<HTMLInputElement>('[aria-label="网页地址"]')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(address, 'http://localhost:5173/')
      address.dispatchEvent(new InputEvent('input', { bubbles: true }))
    })
    await act(() => address.form!.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true })))
    const owner = vi.mocked(browserPreview.open).mock.calls[0]![0]
    await act(() => notify({ owner, type: 'navigation', url: 'http://localhost:5173/settings', canGoBack: true, canGoForward: false }))
    const previewPanel = host.querySelector('section[aria-label="浏览器"]')!
    expect([...previewPanel.querySelectorAll('form button, form input')].map((el) => el.getAttribute('aria-label'))).toEqual([
      '返回上一页', '前进到下一页', '刷新', '网页地址', '地址历史', '标注元素', '框选区域', '视口与缩放', '关闭浏览器',
    ])
    const back = previewPanel.querySelector<HTMLButtonElement>('button[aria-label="返回上一页"]')!
    const annotate = previewPanel.querySelector<HTMLButtonElement>('button[aria-label="标注元素"]')!
    await act(() => useCodex.getState().startDraft('claude'))
    expect(useDock.getState().view).toBe('preview')
    expect(annotate.disabled).toBe(false)
    await act(() => useCodex.setState({ currentCwd: '/another-project', currentThreadId: 'other' }))
    expect(host.querySelector('section[aria-label="浏览器"]')).toBe(previewPanel)
    expect(address.value).toBe('http://localhost:5173/settings')
    expect(browserPreview.open).toHaveBeenCalledOnce()
    expect(browserPreview.close).not.toHaveBeenCalled()
    expect(annotate.disabled).toBe(true)
    await act(() => back.click())
    expect(browserPreview.goBack).toHaveBeenCalledExactlyOnceWith(owner)
    await act(() => notify({ owner, type: 'navigation', url: 'http://localhost:5173/login?redirect=/#private', canGoBack: false, canGoForward: true }))
    expect(address.value).toBe('http://localhost:5173/login?redirect=/#private')
    expect(back.disabled).toBe(true)
    await act(() => useCodex.setState({ currentCwd: '/project', currentThreadId: 'another-thread', currentAgent: 'pi' }))
    expect(annotate.disabled).toBe(false)
    await openMenu()
    expect(item('浏览器').getAttribute('aria-checked')).toBe('true')
    expect(item('搜索').getAttribute('aria-checked')).toBe('false')
    await dismissMenu()
    await act(() => toggle().click())
    expect(browserPreview.close).toHaveBeenCalledWith(owner)
    expect(useBrowserPreview.getState().request).toBeNull()
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(pinned()?.querySelector('button[aria-label="浏览器"]')).toBeInstanceOf(HTMLButtonElement)

    await act(() => useCodex.setState({ currentCwd: '/worktree' }))
    expect(toggle().getAttribute('aria-label')).toBe('选择右侧面板')
    await act(() => useCodex.setState({ currentCwd: '/project' }))
    await act(() => toggle().click())
    expect(browserPreview.open).toHaveBeenLastCalledWith(expect.any(String), 'http://localhost:5173/login?redirect=/#private', expect.anything())
    expect(useDock.getState()).toMatchObject({ view: 'preview', tool: 'search' })
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="关闭浏览器"]')!.click())
    await act(() => browserButton().click())
    expect(browserPreview.open).toHaveBeenLastCalledWith(expect.any(String), 'http://localhost:5173/login', expect.anything())
    expect(localStorage.getItem('qn.browser.workspace-addresses')).not.toMatch(/redirect|private/)

    await act(() => openBrowserPreview('local', '/project', 'http://localhost:7883/', { targetId: 'local', cwd: '/site' }))
    const sourceOwner = vi.mocked(browserPreview.open).mock.lastCall![0]
    await act(() => notify({ owner: sourceOwner, type: 'loading', loading: false, canGoBack: false, canGoForward: false }))
    const sourcePicker = host.querySelector<HTMLButtonElement>('button[aria-label="标注元素"]')!
    expect(sourcePicker.disabled).toBe(true)
    vi.useFakeTimers()
    try {
      await act(() => {
        sourcePicker.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))
        vi.advanceTimersByTime(tooltipDelay)
      })
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('请切回网页所属的工作区，或在当前工作区重新打开浏览器。')
    } finally {
      vi.useRealTimers()
    }
    await act(() => useCodex.setState({ currentCwd: '/site', currentThreadId: 'site-thread' }))
    expect(host.querySelector('button[aria-label="标注元素"]')).toBe(sourcePicker)
    expect(sourcePicker.disabled).toBe(false)
    await act(() => sourcePicker.click())
    expect(browserPreview.setSelecting).toHaveBeenLastCalledWith(sourceOwner, 'element', expect.any(String))
    await act(() => useCodex.setState({ currentCwd: '/project', currentThreadId: 'another-thread' }))
    expect(sourcePicker.disabled).toBe(true)
    expect(browserPreview.setSelecting).toHaveBeenLastCalledWith(sourceOwner, false)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(originalCodex, true)
    useTargets.setState(originalTargets, true)
    useFiles.setState(originalFiles, true)
    useBrowserPreview.setState(originalPreview, true)
    useDock.setState(originalDock, true)
    if (savedDock === null) localStorage.removeItem('qn-dock')
    else localStorage.setItem('qn-dock', savedDock)
    for (const [index, key] of addressKeys.entries()) {
      const saved = savedAddresses[index]
      if (saved == null) localStorage.removeItem(key)
      else localStorage.setItem(key, saved)
    }
    if (previousScroll) Object.defineProperty(Element.prototype, 'scrollIntoView', previousScroll)
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    vi.unstubAllGlobals()
  }
})

it('可选择主机和目录创建项目，信任随项目移除', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalTargets = useTargets.getState()
  const originalUi = useUi.getState()
  const originalProjects = useProjects.getState()
  const originalTrust = useProjectTrust.getState()
  const originalCodex = useCodex.getState()
  const refresh = vi.spyOn(originalCodex, 'refreshThreads').mockResolvedValue()
  const remote: SshTarget = { id: 'project-host', name: '远程主机', kind: 'ssh', host: 'dev.example', username: 'dev', port: 22, auth: { kind: 'agent' } }
  const setRemoteState = (state: 'connecting' | 'ready') => useTargets.setState(({ states }) => ({
    states: { ...states, [remote.id]: { id: remote.id, state } },
  }))
  const connect = vi.fn(async () => setRemoteState('connecting'))
  const rpc = vi.mocked(call)
  const fallback = rpc.getMockImplementation()!
  let saved: Project | undefined
  let failSave = true
  rpc.mockClear().mockImplementation(async (method, params) => {
    if (method === 'projects.list') return saved && (params as { targetId: string }).targetId === saved.targetId ? [saved] : []
    if (method === 'projects.remove') {
      expect(params).toEqual({ id: saved?.id })
      saved = undefined
      return undefined
    }
    if (method === 'projects.save') {
      if (failSave) throw new Error('无法写入项目记录')
      const input = params as { targetId: string; path: string; name: string; trusted: boolean }
      saved = { id: 'new-project', lastOpenedAt: 1, ...input }
      return saved
    }
    return fallback(method, params)
  })
  const keys = ['qn-first-run-complete', 'qn-sidebar-workspace-layout', 'qn-sidebar-collapsed-targets', 'qn-sidebar-targets', 'qn-last-target',
    'qn.projects.order.local', `qn.projects.order.${remote.id}`, `qn.projects.tree.${remote.id}`]
  const savedKeys = keys.map((key) => [key, localStorage.getItem(key)] as const)
  localStorage.setItem(keys[0]!, 'grouped')
  localStorage.setItem(keys[1]!, JSON.stringify([remote.id]))
  const scrollIntoView = vi.fn()
  const previousScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView })
  useTargets.setState({ targets: [LOCAL_TARGET, { ...remote, autoConnectOnStartup: false }], loaded: true, selectedId: LOCAL_TARGET.id,
    states: { local: { id: LOCAL_TARGET.id, state: 'ready' } }, prompts: [], sidebarIds: [], connect,
    load: vi.fn(async () => undefined) })
  useUi.setState({ sidebarCollapsed: false, directoryPickerOpen: false, directoryPickerTarget: null, threadListReveal: null })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const dialog = (title: string) => [...document.querySelectorAll('[role="dialog"]')].find((element) =>
    element.querySelector('h2')?.textContent === title)!
  const button = (parent: ParentNode, label: string) => [...parent.querySelectorAll('button')]
    .find((element) => element.textContent?.trim() === label)!
  const inputText = (input: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  try {
    await act(() => root.render(<App />))
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="新增项目"]')!
    await act(() => trigger.click())
    const modal = dialog('创建项目')
    const name = modal.querySelector<HTMLInputElement>('[aria-label="项目名称"]')!
    expect(document.activeElement).toBe(name)
    expect(button(modal, '创建项目').disabled).toBe(true)
    expect(host.getAttribute('aria-hidden')).toBe('true')
    await act(() => inputText(name, ' 我的项目 '))

    const hostButton = button(modal, '在此电脑上添加文件夹')
    await act(() => hostButton.click())
    const hostPicker = () => document.querySelector('[role="dialog"][aria-label="选择主机"]')!
    await act(() => button(hostPicker(), '添加 SSH 连接').click())
    await act(() => dialog('添加 SSH 连接').querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click())
    expect(name.value).toBe(' 我的项目 ')
    await act(() => hostButton.click())
    const picker = hostPicker()
    const search = picker.querySelector<HTMLInputElement>('[aria-label="搜索目标"]')!
    await act(() => inputText(search, remote.host))
    expect(picker.querySelectorAll('li')).toHaveLength(1)
    await act(() => search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })))
    expect(picker.isConnected).toBe(true)
    await act(() => search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(picker.isConnected).toBe(false)
    expect(button(modal, remote.name)).toBeTruthy()
    expect(connect).toHaveBeenCalledExactlyOnceWith(remote.id)
    expect(document.body.textContent).toContain('正在连接…')
    expect(call).not.toHaveBeenCalledWith('server.req', expect.objectContaining({ method: 'fs.home' }))

    await act(() => setRemoteState('ready'))
    const readHome = () => rpc.mock.calls.filter(([method, params]) => method === 'server.req'
      && (params as { method?: string; targetId?: string }).method === 'fs.home'
      && (params as { targetId?: string }).targetId === remote.id)
    expect(readHome()).toHaveLength(1)
    await act(() => dialog('选择项目目录').querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click())
    await vi.waitFor(() => expect(document.activeElement).toBe(button(modal, '添加')))

    await act(() => button(modal, remote.name).click())
    const selectedHost = hostPicker().querySelector<HTMLButtonElement>('button[aria-pressed="true"]')!
    expect(selectedHost.textContent).toContain(remote.name)
    await act(() => selectedHost.click())
    expect(readHome()).toHaveLength(2)
    expect(connect).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(dialog('选择项目目录').contains(document.activeElement)).toBe(true))
    await act(() => button(dialog('选择项目目录'), '选择当前目录').click())
    expect(modal.textContent).toContain('/projects')
    expect(name.value).toBe(' 我的项目 ')
    const saves = () => rpc.mock.calls.filter(([method]) => method === 'projects.save')
    expect(saves()).toHaveLength(0)
    // 选好目录直接确认信任，取消后可从创建对话框重试。
    expect(dialog('信任此项目？')).toBeTruthy()
    await act(() => dialog('信任此项目？').querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click())
    expect(name.value).toBe(' 我的项目 ')
    expect(saves()).toHaveLength(0)
    await act(() => button(modal, '创建项目').click())
    await act(() => button(dialog('信任此项目？'), '信任').click())
    expect(modal.textContent).toContain('无法写入项目记录')
    expect(name.value).toBe(' 我的项目 ')
    expect(saves()).toHaveLength(1)

    failSave = false
    await act(() => button(modal, '创建项目').click())
    await act(() => button(dialog('信任此项目？'), '信任').click())
    expect(saves()).toHaveLength(2)
    expect(saves().at(-1)).toEqual(['projects.save', { targetId: remote.id, path: '/projects', trusted: true, hidden: false, name: '我的项目' }])
    expect(modal.isConnected).toBe(false)
    expect(useTargets.getState().selectedId).toBe(remote.id)
    expect(useTargets.getState().sidebarIds).toContain(remote.id)
    expect(projectListOf(useProjects.getState(), remote.id).projects).toEqual([expect.objectContaining({ trusted: true })])
    expect(useProjects.getState().selectedId).toBe(saved?.id)
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    const projectButton = host.querySelector<HTMLButtonElement>('aside button[data-qn-tip="我的项目"]')!
    expect(projectButton).toBeTruthy()
    expect(projectButton.getAttribute('aria-expanded')).toBe('true')
    expect(projectButton.getAttribute('aria-current')).toBe('location')
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', inline: 'nearest' })

    await act(() => trigger.click())
    expect(dialog('创建项目').querySelector<HTMLInputElement>('[aria-label="项目名称"]')!.value).toBe('')
    await act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(dialog('创建项目')).toBeUndefined()
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger))

    const more = projectButton.parentElement!.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!
    await act(() => more.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })))
    const menu = document.getElementById(more.getAttribute('aria-controls')!)!
    const actions = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    expect(actions.map((item) => item.textContent?.trim())).not.toContain('取消信任')
    const remove = actions.find((item) => item.textContent?.trim() === '移除项目')!
    await act(() => remove.click())
    expect(projectListOf(useProjects.getState(), remote.id).projects).toEqual([])
    expect(useProjects.getState().selectedId).toBeNull()
    expect(useCodex.getState().currentCwd).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useUi.setState(originalUi, true)
    useTargets.setState(originalTargets, true)
    useProjects.setState(originalProjects, true)
    useProjectTrust.setState(originalTrust, true)
    useCodex.setState(originalCodex, true)
    refresh.mockRestore()
    rpc.mockImplementation(fallback)
    savedKeys.forEach(([key, value]) => value === null ? localStorage.removeItem(key) : localStorage.setItem(key, value))
    if (previousScroll) Object.defineProperty(Element.prototype, 'scrollIntoView', previousScroll)
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    vi.unstubAllGlobals()
  }
})

it.each([false, true])('选中包含多个仓库的目录时可作为项目组导入，其中已有项目（%s）时默认只添加新仓库', async (hasProject) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalTargets = useTargets.getState()
  const originalProjects = useProjects.getState()
  const originalTrust = useProjectTrust.getState()
  const originalCodex = useCodex.getState()
  const originalUi = useUi.getState()
  const stored = Object.entries(localStorage)
  const rpc = vi.mocked(call)
  const fallback = rpc.getMockImplementation()!
  let projects: Project[] = hasProject
    ? [{ id: 'api', targetId: LOCAL_TARGET.id, name: 'api', path: '/projects/api', lastOpenedAt: 1, trusted: true }]
    : []
  rpc.mockClear().mockImplementation(async (method, params) => {
    const request = params as { method?: string; params?: { path?: string } } | undefined
    if (method === 'projects.save') {
      const input = params as Pick<Project, 'targetId' | 'path' | 'trusted'>
      const saved: Project = { ...input, id: 'web', name: 'web', lastOpenedAt: 2 }
      projects = [...projects, saved]
      return saved
    }
    if (method === 'server.req' && request?.method === 'fs.list') {
      return { path: '/projects', entries: ['api', 'web'].map((name) => ({ name, kind: 'dir' })) }
    }
    if (method === 'server.req' && request?.method === 'fs.findRepos') {
      return { path: '/projects', isRepo: false, truncated: false, repos: [
        { path: '/projects/api', name: 'api', depth: 1 },
        { path: '/projects/web', name: 'web', depth: 1 },
      ] }
    }
    if (method === 'projects.importGroup') {
      const input = params as { targetId: string; path: string; trusted: boolean; memberPaths: string[] }
      const group: Project = { id: 'group', targetId: input.targetId, name: 'projects', path: input.path, lastOpenedAt: 2, trusted: input.trusted, group: true }
      const members = input.memberPaths.map((path, index): Project => ({
        id: `member-${index}`, targetId: input.targetId, name: path.split('/').at(-1)!, path, lastOpenedAt: 1, trusted: input.trusted, groupId: 'group',
      }))
      projects = [group, ...members]
      return { group, members }
    }
    if (method === 'projects.list') return projects
    return fallback(method, params)
  })
  useTargets.setState({
    targets: [LOCAL_TARGET], loaded: true, selectedId: LOCAL_TARGET.id, prompts: [], notice: null, sidebarIds: [],
    states: { local: { id: LOCAL_TARGET.id, state: 'ready' } }, load: vi.fn(async () => undefined),
  })
  useProjects.setState({ byTarget: {}, selectedId: null })
  useUi.setState({ sidebarCollapsed: false, directoryPickerOpen: false, directoryPickerTarget: null, threadListReveal: null })
  localStorage.setItem('qn-first-run-complete', '1')
  const previousScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const button = (parent: ParentNode, label: string) => [...parent.querySelectorAll('button')]
    .find((item) => item.textContent?.trim() === label)!
  const dialog = (title: string) => [...document.querySelectorAll('[role="dialog"]')]
    .find((item) => item.querySelector('h2')?.textContent === title)!

  try {
    await act(() => root.render(<App />))
    if (hasProject) {
      // 勾选多个目录：信任只问新目录，已保存的项目不传信任选择。
      await act(() => useUi.getState().openDirectoryPicker(LOCAL_TARGET.id))
      for (const name of ['api', 'web']) {
        await act(() => [...dialog('选择项目目录').querySelectorAll('label')]
          .find((item) => item.textContent === `勾选 ${name}`)!.querySelector('button')!.click())
      }
      await act(() => button(dialog('选择项目目录'), '选择勾选的目录').click())
      const trust = dialog('信任此项目？')
      expect(trust.textContent).toContain('/projects/web')
      expect(trust.textContent).not.toContain('/projects/api')
      await act(() => button(trust, '信任').click())
      expect(rpc.mock.calls.filter(([method]) => method === 'projects.save').map(([, params]) => params)).toEqual([
        { targetId: LOCAL_TARGET.id, path: '/projects/api', trusted: undefined, hidden: false },
        { targetId: LOCAL_TARGET.id, path: '/projects/web', trusted: true, hidden: false },
      ])
      projects = projects.filter(({ path }) => path === '/projects/api').slice(0, 1)
      await act(() => useProjects.getState().load(LOCAL_TARGET.id))
      rpc.mockClear()
    }
    await act(() => useUi.getState().openDirectoryPicker(LOCAL_TARGET.id))
    await act(() => button(dialog('选择项目目录'), '选择当前目录').click())
    expect(dialog('信任此项目？')).toBeUndefined()
    const groupDialog = dialog('添加项目组？')
    expect(groupDialog.textContent).toContain('api')
    await act(() => button(groupDialog, '信任').click())
    if (hasProject) {
      expect(rpc.mock.calls.filter(([method]) => method === 'projects.importGroup')).toEqual([])
      expect(rpc.mock.calls.filter(([method]) => method === 'projects.save').map(([, params]) => params))
        .toEqual([expect.objectContaining({ path: '/projects/web' })])
      return
    }
    expect(rpc).toHaveBeenCalledWith('projects.importGroup', {
      targetId: LOCAL_TARGET.id, path: '/projects', trusted: true, memberPaths: ['/projects/api', '/projects/web'],
    })
    expect(useProjects.getState().selectedId).toBe('group')
    expect(useCodex.getState().currentCwd).toBe('/projects')
    const members = host.querySelector('[role="group"][aria-label="projects 中的项目"]')
    expect(members?.textContent).toContain('api')
    expect(members?.textContent).toContain('web')
  } finally {
    await act(() => root.unmount())
    host.remove()
    if (previousScroll) Object.defineProperty(Element.prototype, 'scrollIntoView', previousScroll)
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    useTargets.setState(originalTargets, true)
    useProjects.setState(originalProjects, true)
    useProjectTrust.setState(originalTrust, true)
    useCodex.setState(originalCodex, true)
    useUi.setState(originalUi, true)
    localStorage.clear()
    stored.forEach(([key, value]) => localStorage.setItem(key, value))
    rpc.mockImplementation(fallback)
    vi.unstubAllGlobals()
  }
})

it.each(['本机', '导入', '远程', '稍后'])('空白工作区可从引导选择%s', async (option) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const previousScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  const originalTargets = useTargets.getState()
  const originalProjects = useProjects.getState()
  const originalCodex = useCodex.getState()
  const originalUi = useUi.getState()
  const originalTrust = useProjectTrust.getState()
  const stored = Object.entries(localStorage)
  const rpc = vi.mocked(call)
  const fallback = rpc.getMockImplementation()!
  const remote: SshTarget = {
    id: 'first-ssh', kind: 'ssh', name: 'dev', host: 'dev.example', port: 22, username: 'root', auth: { kind: 'password' },
  }
  let finishConnection: (() => void) | undefined
  let failDirect: ((error: Error) => void) | undefined
  let project: Project | undefined
  // 导入路线模拟只装了 Claude：默认使用 SDK 对话，完成引导后留在草稿页。
  const installed = option === '导入' ? 'claude' : 'codex'
  const originalDock = useTerminalDock.getState()
  const openTerminal = vi.fn()
  const claude = AGENT_CAPABILITIES.claude as { chat: boolean }
  claude.chat = installed !== 'claude'
  useTerminalDock.setState({ openNew: openTerminal })
  localStorage.removeItem('qn-first-run-complete')
  rpc.mockClear().mockImplementation(async (method, params) => {
    if (method === 'target.test') return { os: 'Linux', nodeVersion: '26' }
    if (method === 'targets.save') return remote
    if (method === 'target.connect') {
      await new Promise<void>((resolve) => { finishConnection = resolve })
      useTargets.setState(({ states }) => ({ states: { ...states, [remote.id]: { id: remote.id, state: 'ready' } } }))
      return
    }
    if (method === 'target.enableDirect') return new Promise((_resolve, reject) => { failDirect = reject })
    if (method === 'projects.save') {
      const input = params as Pick<Project, 'targetId' | 'path' | 'trusted'>
      project = { ...input, id: 'first-project', name: 'projects', lastOpenedAt: 1 }
      return project
    }
    if (method === 'projects.list') return project?.targetId === (params as { targetId: string }).targetId ? [project] : []
    if (method === 'projects.scanSources') {
      return option === '导入' ? {
        projects: [{ path: '/projects', name: 'projects', sources: ['codex', 'cursor'], lastUsedAt: 5, isRepo: true, added: false }],
        missing: 0, remote: 0,
      } : { projects: [], missing: 0, remote: 0 }
    }
    if (method === 'projects.addLocal') {
      const { projects: [item], trusted } = params as { projects: Array<{ path: string }>; trusted: boolean }
      project = { id: 'first-project', targetId: LOCAL_TARGET.id, name: 'projects', path: item!.path, lastOpenedAt: 5, trusted }
      return [project]
    }
    const request = params as { method?: string; params?: { agent?: string } } | undefined
    if (method === 'server.req' && request?.method === 'agent.probe') {
      const found = request.params?.agent === installed
      return { found, path: found ? `/usr/bin/${installed}` : '', ...(found ? { version: '1.2.3' } : {}) }
    }
    if (method === 'server.req' && request?.method === 'agent.authStatus') return { status: 'loggedIn' }
    if (method === 'server.req' && request?.method === 'codex.open' && request.params?.agent === 'claude') {
      return { initialize: {}, lastSeq: 0, capabilities: { chat: true } }
    }
    return fallback(method, params)
  })
  useTargets.setState({
    targets: [LOCAL_TARGET], loaded: true, selectedId: LOCAL_TARGET.id, prompts: [], notice: null, sidebarIds: [],
    states: { local: { id: LOCAL_TARGET.id, state: 'ready' } }, load: vi.fn(async () => undefined),
  })
  useProjects.setState({ byTarget: {}, selectedId: null })
  useUi.setState({ sidebarCollapsed: false, directoryPickerOpen: false, directoryPickerTarget: null })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const button = (parent: ParentNode, label: string) => [...parent.querySelectorAll('button')]
    .find((item) => item.textContent?.trim() === label || item.querySelector('span > span')?.textContent === label)!
  const dialog = (title: string) => [...document.querySelectorAll('[role="dialog"]')]
    .find((item) => item.querySelector('h2')?.textContent === title)!
  const fill = (input: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  try {
    await act(() => root.render(<App />))
    expect(host.textContent).toContain('欢迎使用 QingCode')
    if (option === '稍后') {
      await act(() => button(host, '稍后设置').click())
      expect(host.textContent).toContain('开始构建')
      expect(localStorage.getItem('qn-first-run-complete')).toBe('1')
      await act(() => root.render(<App key="restart" />))
      expect(host.textContent).not.toContain('欢迎使用 QingCode')
      return
    }

    if (option === '本机') {
      await act(() => button(host, '在这台电脑上').click())
      expect(rpc).not.toHaveBeenCalledWith('target.connect', expect.anything())
      expect(button(host, '导入 Codex 和 Cursor 项目')).toBeUndefined()
    } else if (option === '导入') {
      await act(() => button(host, '导入 Codex 和 Cursor 项目').click())
      await act(() => button(dialog('导入 Codex 和 Cursor 项目'), '导入并信任').click())
      expect(rpc).toHaveBeenCalledWith('projects.addLocal', {
        projects: [{ path: '/projects', name: 'projects', lastUsedAt: 5 }], trusted: true,
      })
      expect(dialog('导入 Codex 和 Cursor 项目')).toBeUndefined()
    } else {
      await act(() => button(host, '在另一台电脑或服务器上').click())
      const form = dialog('添加 SSH 连接')
      const address = form.querySelector<HTMLInputElement>('[placeholder="主机"]')!
      expect(document.activeElement).toBe(address)
      await act(() => {
        fill(address, remote.host)
        fill(form.querySelector<HTMLInputElement>('input[type="password"]')!, 'test-password')
      })
      await act(() => button(form, '保存并连接').click())
      // 远程路线保存连接后仍在引导中，选好目录才结束第一步。
      expect(localStorage.getItem('qn-first-run-complete')).toBeNull()
      expect(dialog('确认开启直连加速')).toBeUndefined()
      expect(dialog('选择项目目录').textContent).toContain('正在连接…')
      expect(rpc).not.toHaveBeenCalledWith('target.enableDirect', expect.anything())
      expect(rpc).not.toHaveBeenCalledWith('server.req', expect.objectContaining({ method: 'fs.home' }))
      await act(() => finishConnection!())
      expect(rpc).toHaveBeenCalledWith('target.enableDirect', { id: remote.id, reuseListener: true, password: 'test-password' })
      expect(rpc).toHaveBeenCalledWith('server.req', { targetId: remote.id, method: 'fs.home', params: {} })
      await act(() => failDirect!(new Error('端口已被占用')))
      expect(useTargets.getState().notice).toContain('端口已被占用')
      expect(useTargets.getState().states[remote.id]?.state).toBe('ready')
    }

    const targetId = option === '远程' ? remote.id : LOCAL_TARGET.id
    if (option !== '导入') {
      expect(rpc).toHaveBeenCalledWith('server.req', { targetId, method: 'fs.home', params: {} })
      await act(() => button(dialog('选择项目目录'), '选择当前目录').click())
      await act(() => button(dialog('信任此项目？'), '信任').click())
    }
    expect(useTargets.getState().selectedId).toBe(targetId)
    expect(useCodex.getState().currentCwd).toBe('/projects')
    expect(host.textContent).not.toContain('欢迎使用 QingCode')
    expect(localStorage.getItem('qn-first-run-complete')).toBe('1')
    // 第二步准备 AI 助手：一种已安装并登录，其余未安装可一键安装。
    expect(host.querySelector('h1')?.textContent).toBe('准备 AI 助手')
    await vi.waitFor(() => expect(host.textContent).toContain('已安装 · 1.2.3 · 已登录'))
    expect(rpc).toHaveBeenCalledWith('server.req', { targetId, method: 'agent.probe', params: { agent: installed } })
    expect([...host.querySelectorAll('button')].filter((item) => item.textContent === '安装')).toHaveLength(2)
    await act(() => button(host, '开始对话').click())
    expect(host.querySelector('h1')?.textContent).not.toBe('准备 AI 助手')
    expect(host.textContent).toContain('开始构建')
    if (installed === 'claude') {
      expect(useCodex.getState().currentAgent).toBe('claude')
    }
    // Claude 默认使用 SDK 对话，与 Codex 一样留在对话草稿。
    expect(openTerminal).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(originalTargets, true)
    useProjects.setState(originalProjects, true)
    useTerminalDock.setState(originalDock, true)
    claude.chat = true
    useProjectTrust.setState(originalTrust, true)
    useCodex.setState(originalCodex, true)
    useUi.setState(originalUi, true)
    localStorage.clear()
    stored.forEach(([key, value]) => localStorage.setItem(key, value))
    rpc.mockImplementation(fallback)
    if (previousScroll) Object.defineProperty(Element.prototype, 'scrollIntoView', previousScroll)
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    vi.unstubAllGlobals()
  }
})

it.each(['ssh', 'direct'] as const)('可在设置连接页新增 %s 目标并查看及编辑备注', async (kind) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalTargets = useTargets.getState()
  const originalUi = useUi.getState()
  const originalSettingsDialog = useSettingsDialog.getState()
  const stored = Object.entries(localStorage)
  const rpc = vi.mocked(call)
  const fallback = rpc.getMockImplementation()!
  const remote: SshTarget | DirectTarget = kind === 'ssh'
    ? { id: 'new-ssh', kind, name: '开发主机', host: 'dev.example', port: 22, username: 'root', auth: { kind: 'password' } }
    : { id: 'new-direct', kind, name: '直连主机', host: 'direct.example', port: 47390, fingerprint: 'ab'.repeat(32) }
  const connect = vi.fn(async () => undefined)
  let savedNote: string | undefined
  rpc.mockClear().mockImplementation(async (method, params) => {
    if (method === 'target.test') return { os: 'Linux', nodeVersion: '26' }
    if (method === 'targets.save') {
      const { note } = params as { note?: string }
      if (note !== undefined) savedNote = note || undefined
      return { ...remote, note: savedNote }
    }
    return fallback(method, params)
  })
  useTargets.setState({ targets: [LOCAL_TARGET], loaded: true, selectedId: LOCAL_TARGET.id, prompts: [], sidebarIds: [],
    states: { local: { id: LOCAL_TARGET.id, state: 'ready' } }, load: vi.fn(async () => undefined), connect })
  useUi.setState({ sidebarCollapsed: false })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const button = (parent: ParentNode, label: string) => [...parent.querySelectorAll('button')]
    .find((item) => item.textContent?.trim() === label)!
  const fill = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const noteInput = (form: ParentNode) => [...form.querySelectorAll('label')]
    .find((label) => label.textContent === '备注（可选）')!.control as HTMLTextAreaElement

  try {
    await act(() => root.render(<App />))
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="连接"]')!.click())
    await act(() => vi.dynamicImportSettled())
    const settings = host.querySelector('main[aria-labelledby="settings-title"]')!
    const add = button(settings, '新增连接')
    await act(() => {
      add.focus()
      add.click()
    })
    const form = document.querySelector('[role="dialog"]')!
    const address = form.querySelector<HTMLInputElement>('[placeholder="主机"]')!
    expect(document.activeElement).toBe(address)
    if (remote.kind === 'direct') {
      await act(() => button(form, '直连（连接码）').click())
      const code = encodeDirectCode({
        v: 1, hosts: [remote.host], port: remote.port, fingerprint: remote.fingerprint,
        name: remote.name, token: 'test-direct-token',
      })
      await act(() => fill(form.querySelector('textarea')!, code))
    } else {
      await act(() => {
        fill(address, remote.host)
        fill(form.querySelector<HTMLInputElement>('[placeholder="名称"]')!, remote.name)
        fill(form.querySelector<HTMLInputElement>('input[type="password"]')!, 'test-password')
      })
    }

    const note = '𠮷'.repeat(200)
    const save = button(form, '保存并连接')
    await act(() => fill(noteInput(form), `${note}字`))
    expect(save.disabled).toBe(true)
    expect(noteInput(form).getAttribute('aria-invalid')).toBe('true')
    await act(() => fill(noteInput(form), note))
    expect(save.disabled).toBe(false)
    await act(() => save.click())
    expect(rpc).toHaveBeenCalledWith('targets.save', expect.objectContaining({ name: remote.name, host: remote.host, note }))
    expect(connect).toHaveBeenCalledWith(remote.id, remote.kind === 'ssh' ? { password: 'test-password', remember: true } : {})
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    const [localRow, remoteRow] = settings.querySelectorAll('section li')
    expect(localRow?.textContent).toContain('本机进程')
    expect(remoteRow?.textContent).toContain(`${remote.host}:${remote.port}`)
    expect(remoteRow?.textContent).toContain(note)
    await act(async () => {
      await vi.waitFor(() => expect(document.activeElement).toBe(add))
    })

    rpc.mockClear()
    connect.mockClear()
    await act(() => button(remoteRow!, '编辑').click())
    const edit = document.querySelector('[role="dialog"]')!
    expect(noteInput(edit).value).toBe(note)
    await act(() => fill(noteInput(edit), ''))
    await act(() => button(edit, '保存').click())
    expect(rpc).toHaveBeenCalledWith('targets.save', expect.objectContaining({ id: remote.id, note: '' }))
    expect(rpc).not.toHaveBeenCalledWith('target.test', expect.anything())
    expect(connect).not.toHaveBeenCalled()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(remoteRow?.textContent).not.toContain(note)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettingsDialog.setState(originalSettingsDialog, true)
    useUi.setState(originalUi, true)
    useTargets.setState(originalTargets, true)
    localStorage.clear()
    stored.forEach(([key, value]) => localStorage.setItem(key, value))
    rpc.mockImplementation(fallback)
    vi.unstubAllGlobals()
  }
})

it('从「我的设备」打开另一台设备时切过去并连接，添加项目接着选择它的目录', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalTargets = useTargets.getState()
  const node: DirectTarget = {
    id: 'node-b', kind: 'direct', name: '书房电脑', host: 'b.qnhub.invalid', port: 1, fingerprint: 'f', node: { memberId: 'b', name: '书房电脑' },
  }
  const connect = vi.fn(async (id: string) => useTargets.setState((state) => ({ states: { ...state.states, [id]: { id, state: 'ready' as const } } })))
  useTargets.setState({
    targets: [LOCAL_TARGET, node], loaded: true, selectedId: LOCAL_TARGET.id, sidebarIds: [], states: { local: { id: 'local', state: 'ready' } },
    load: async () => {}, connect, connectOnStartup: vi.fn(),
  })
  localStorage.setItem('qn-first-run-complete', '1')
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const picker = () => [...document.querySelectorAll('[role="dialog"]')].find((item) => item.querySelector('h2')?.textContent === '选择项目目录')
  try {
    await act(async () => root.render(<App />))
    await act(async () => useUi.getState().requestTargetOpen(node.id))
    expect(useTargets.getState().selectedId).toBe(node.id)
    expect(useTargets.getState().sidebarIds).toEqual([node.id])
    expect(connect.mock.calls.map(([id]) => id)).toEqual([node.id])
    expect(picker()).toBeUndefined()
    expect(useUi.getState().targetOpenRequest).toBeNull()
    // jsdom 没有实现滚动。
    Element.prototype.scrollIntoView ??= () => undefined
    const project = { id: 'p1', targetId: node.id, name: 'app', path: '/work/app', lastOpenedAt: 1, trusted: false }
    await act(async () => {
      useProjects.setState((state) => ({ byTarget: { ...state.byTarget, [node.id]: { projects: [project], loading: false, error: null } } }))
      useUi.getState().requestProjectOpen(project)
    })
    expect(useProjects.getState().selectedId).toBe('p1')
    expect(useCodex.getState()).toMatchObject({ currentTargetId: node.id, currentCwd: '/work/app' })
    await act(async () => useUi.getState().requestTargetOpen(node.id, true))
    expect(picker()).toBeTruthy()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    useTargets.setState(originalTargets, true)
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})

it('唯一的本机已禁用时可以从欢迎页进入连接设置并恢复', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalTargets = useTargets.getState()
  const originalCodex = useCodex.getState()
  const originalDialog = useSettingsDialog.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const connect = vi.fn(async () => undefined)
  try {
    useTargets.setState({ targets: [{ ...LOCAL_TARGET, enabled: false }], loaded: true, states: {},
      selectedId: 'local', load: async () => {}, connect })
    useCodex.setState({ currentTargetId: 'local', currentThreadId: null, currentCwd: null })
    await act(() => root.render(<App />))
    const settings = [...host.querySelectorAll<HTMLButtonElement>('.qn-welcome button')]
      .find((button) => button.textContent === '连接设置')
    expect(settings).toBeTruthy()
    await act(() => settings!.click())
    await act(() => vi.dynamicImportSettled())
    expect(useSettingsDialog.getState().section).toBe('connections')
    expect(connect).not.toHaveBeenCalled()
    const toggle = host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="启用连接 本机"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await act(() => toggle.click())
    expect(connect).toHaveBeenCalledExactlyOnceWith('local')
    expect(toggle.getAttribute('aria-checked')).toBe('true')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(originalTargets, true)
    useCodex.setState(originalCodex, true)
    useSettingsDialog.setState(originalDialog, true)
    vi.unstubAllGlobals()
  }
})

it('可在设置连接页连接和断开远程主机，并确认 SSH Server 更新', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalTargets = useTargets.getState()
  const originalUi = useUi.getState()
  const originalSettingsDialog = useSettingsDialog.getState()
  const remote: SshTarget = { id: 'saved-connection', name: '远程主机', kind: 'ssh', host: 'dev.example', username: 'dev', port: 22, auth: { kind: 'password' } }
  const direct: DirectTarget = { id: 'saved-direct', name: '直连主机', kind: 'direct', host: 'direct.example', port: 443, fingerprint: 'a'.repeat(64) }
  const connect = vi.fn(async (id: string) => useTargets.setState(({ states }) => ({
    states: { ...states, [id]: { id, state: 'connecting' } },
  })))
  const forceUpdate = vi.fn(async () => undefined)
  useTargets.setState({ targets: [LOCAL_TARGET, remote, direct], loaded: true, selectedId: LOCAL_TARGET.id,
    states: { local: { id: LOCAL_TARGET.id, state: 'ready', serverUpToDate: true }, [direct.id]: { id: direct.id, state: 'ready' } },
    load: vi.fn(async () => undefined), connect, forceUpdate })
  useUi.setState({ sidebarCollapsed: false })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const setRemoteVersion = (serverUpToDate: boolean) => useTargets.setState(({ states }) => ({
    states: { ...states, [remote.id]: { id: remote.id, state: 'ready', serverUpToDate } },
  }))
  const findButton = (parent: ParentNode, label: string) => [...parent.querySelectorAll<HTMLButtonElement>('button')]
    .find((button) => button.textContent?.trim() === label)

  try {
    await act(() => root.render(<App />))
    const connections = host.querySelector<HTMLButtonElement>('[aria-label="连接"]')!
    await act(() => connections.click())
    await act(() => vi.dynamicImportSettled())
    const settings = host.querySelector('main[aria-labelledby="settings-title"]')!
    expect(settings.querySelector('nav [aria-current="page"]')?.textContent).toBe('连接')
    const [localRow, remoteRow, directRow] = [...settings.querySelectorAll('section ul li')]
    expect(findButton(localRow!, '强制更新 Server')?.disabled).toBe(true)
    expect(findButton(localRow!, '连接')).toBeUndefined()
    expect(findButton(localRow!, '断开')).toBeUndefined()
    expect(findButton(remoteRow!, '强制更新 Server')).toBeUndefined()
    expect(remoteRow!.textContent).toContain('自动连接需要已保存的 SSH 密码')
    expect(localRow!.querySelector('[role="checkbox"]')).toBeNull()
    const autoConnect = remoteRow!.querySelector<HTMLButtonElement>('[role="checkbox"]')!
    expect(autoConnect.getAttribute('aria-checked')).toBe('true')
    await act(() => autoConnect.click())
    expect(call).toHaveBeenCalledWith('target.setAutoConnectOnStartup', { id: remote.id, enabled: false })
    expect(autoConnect.getAttribute('aria-checked')).toBe('false')

    await act(() => findButton(remoteRow!, '连接')!.click())
    const credentials = document.querySelector('[role="dialog"]')!
    expect(credentials.textContent).toContain(`连接到 ${remote.name}`)
    expect(connect).not.toHaveBeenCalled()
    const password = credentials.querySelector<HTMLInputElement>('input[type="password"]')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(password, 'test-password')
      password.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() => findButton(credentials, '连接')!.click())
    expect(connect).toHaveBeenCalledExactlyOnceWith(remote.id, { password: 'test-password', remember: true })
    expect(useTargets.getState().selectedId).toBe(LOCAL_TARGET.id)
    expect(remoteRow!.querySelector('[role="status"]')?.textContent).toBe('连接中')
    await act(() => useTargets.setState(({ states }) => ({
      states: { ...states, [remote.id]: { id: remote.id, state: 'deploying', detail: '检测远端环境' } },
    })))
    expect(remoteRow!.querySelector('[role="status"]')?.textContent).toBe('检测远端环境')
    await act(() => findButton(remoteRow!, '取消连接')!.click())
    expect(call).toHaveBeenCalledWith('target.disconnect', { id: remote.id })
    expect(remoteRow!.querySelector('[role="status"]')).toBeNull()
    expect(findButton(remoteRow!, '连接')?.disabled).toBe(false)

    await act(() => setRemoteVersion(false))
    expect(findButton(remoteRow!, '连接')).toBeUndefined()
    const updateEntry = host.querySelector('[aria-label="连接 · Server 待更新"]')
    expect(updateEntry).toBe(connections)
    expect(updateEntry?.querySelector('[aria-hidden="true"].bg-qn-warn')).toBeTruthy()
    expect(updateEntry?.textContent).toBe('')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(remoteRow?.textContent).toContain('有可用更新')

    await act(() => useUi.setState({ sidebarCollapsed: true }))
    const update = findButton(remoteRow!, '强制更新 Server')!
    await act(() => update.click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain(remote.name)
    expect(forceUpdate).not.toHaveBeenCalled()
    await act(() => findButton(dialog, '取消')!.click())
    await vi.waitFor(() => expect(document.activeElement).toBe(update))
    await act(() => update.click())
    await act(() => findButton(document.querySelector('[role="dialog"]')!, '强制更新')!.click())
    expect(forceUpdate).toHaveBeenCalledExactlyOnceWith(remote.id)

    await act(() => setRemoteVersion(true))
    expect(remoteRow?.textContent).not.toContain('有可用更新')
    expect(update.disabled).toBe(true)
    await act(() => useUi.setState({ sidebarCollapsed: false }))
    expect(host.querySelector('[aria-label="连接 · Server 待更新"]')).toBeNull()

    const enabledSwitch = remoteRow!.querySelector<HTMLButtonElement>('[role="switch"]')!
    expect(enabledSwitch.getAttribute('aria-checked')).toBe('true')
    await act(() => enabledSwitch.click())
    expect(call).toHaveBeenCalledWith('target.setEnabled', { id: remote.id, enabled: false })
    expect(enabledSwitch.getAttribute('aria-checked')).toBe('false')
    expect(remoteRow!.textContent).toContain('已禁用')
    expect(autoConnect.disabled).toBe(true)
    expect(findButton(remoteRow!, '连接')?.disabled).toBe(true)
    await act(() => enabledSwitch.click())
    expect(call).toHaveBeenCalledWith('target.setEnabled', { id: remote.id, enabled: true })
    expect(autoConnect.disabled).toBe(false)
    expect(autoConnect.getAttribute('aria-checked')).toBe('false')
    expect(findButton(remoteRow!, '连接')?.disabled).toBe(false)

    await act(() => setRemoteVersion(true))
    await act(() => findButton(remoteRow!, '断开')!.click())
    expect(call).toHaveBeenCalledWith('target.disconnect', { id: remote.id })
    expect(findButton(remoteRow!, '连接')?.disabled).toBe(false)

    const localSwitch = localRow!.querySelector<HTMLButtonElement>('[role="switch"]')!
    expect(localSwitch.getAttribute('aria-checked')).toBe('true')
    await act(() => localSwitch.click())
    expect(call).toHaveBeenCalledWith('target.setEnabled', { id: 'local', enabled: false })
    expect(localSwitch.getAttribute('aria-checked')).toBe('false')
    expect(localRow!.textContent).toContain('已禁用')
    expect(findButton(localRow!, '强制更新 Server')).toBeUndefined()
    expect(useTargets.getState().selectedId).toBe(direct.id)
    expect(useTargets.getState().states[direct.id]?.state).toBe('ready')
    await act(() => localSwitch.click())
    expect(connect).toHaveBeenLastCalledWith('local')
    expect(useTargets.getState().selectedId).toBe(direct.id)

    await act(() => findButton(directRow!, '断开')!.click())
    expect(call).toHaveBeenCalledWith('target.disconnect', { id: direct.id })
    await act(() => findButton(directRow!, '连接')!.click())
    expect(connect).toHaveBeenLastCalledWith(direct.id)
    expect(directRow!.querySelector('[role="status"]')?.textContent).toBe('连接中')
    expect(findButton(directRow!, '取消连接')?.disabled).toBe(false)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettingsDialog.setState(originalSettingsDialog, true)
    useUi.setState(originalUi, true)
    useTargets.setState(originalTargets, true)
    vi.unstubAllGlobals()
  }
})

it('SSH 后台连接失败只在远程连接入口标记，可打开连接页查看原因并重试', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalTargets = useTargets.getState()
  const originalUi = useUi.getState()
  const originalSettingsDialog = useSettingsDialog.getState()
  const remote: SshTarget = { id: 'offline-host', name: '离线主机', kind: 'ssh', host: 'offline.example', username: 'dev', port: 22, auth: { kind: 'agent' }, autoConnectOnStartup: false }
  const other = { ...remote, id: 'other-host', name: '另一台主机' }
  const reason = 'SSH 连接被拒绝，请检查远程主机的 SSH 服务和端口'
  const connect = vi.fn(async () => undefined)
  const localState = { id: LOCAL_TARGET.id, state: 'ready' } as const
  const fail = (...targets: SshTarget[]) => useTargets.setState({
    states: { local: localState, ...Object.fromEntries(targets.map(({ id }) => [id, { id, state: 'error', detail: reason } as const])) },
  })
  useTargets.setState({ targets: [LOCAL_TARGET, remote, other], loaded: true, selectedId: LOCAL_TARGET.id,
    states: { local: localState }, sidebarIds: [], connectErrors: {}, load: vi.fn(async () => undefined), connect })
  useUi.setState({ sidebarCollapsed: true })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const connectionEntry = () => host.querySelector<HTMLButtonElement>('[aria-label="连接 · 连接失败"]')
  const mainAlert = () => host.querySelector('.qn-vt-main [role="alert"]')

  try {
    await act(() => root.render(<App />))
    await act(() => fail(remote, other))
    expect(mainAlert()).toBeNull()
    expect(connectionEntry()).toBeNull()

    await act(() => useUi.setState({ sidebarCollapsed: false }))
    // 已关闭自动连接的主机失败不主动提醒；重新开启后才亮红点。
    expect(connectionEntry()).toBeNull()
    await act(() => useTargets.setState({ targets: [LOCAL_TARGET, { ...remote, autoConnectOnStartup: true }, { ...other, autoConnectOnStartup: true }] }))
    expect(connectionEntry()?.querySelector('[aria-hidden="true"].bg-qn-danger')).toBeTruthy()
    expect(connectionEntry()?.textContent).toBe('')
    expect(mainAlert()).toBeNull()
    await act(() => fail(remote))
    expect(connectionEntry()).toBeTruthy()
    await act(() => connectionEntry()!.click())
    await act(() => vi.dynamicImportSettled())
    const settings = host.querySelector('main[aria-labelledby="settings-title"]')!
    // 打开连接页即视为已读，红点熄灭。
    expect(connectionEntry()).toBeNull()
    const failedRow = [...settings.querySelectorAll('li')].find((row) => row.textContent?.includes(remote.name))
    expect(failedRow?.querySelector('[role="alert"]')?.textContent).toBe(`连接失败\n${reason}`)
    const retry = [...failedRow!.querySelectorAll('button')].find((button) => button.textContent?.trim() === '重试连接')!
    await act(() => retry.click())
    expect(connect).toHaveBeenCalledExactlyOnceWith(remote.id)
    await act(() => useTargets.setState({ states: { local: localState, [remote.id]: { id: remote.id, state: 'ready' } } }))
    expect(connectionEntry()).toBeNull()
    expect(failedRow?.querySelector('[role="alert"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettingsDialog.setState(originalSettingsDialog, true)
    useUi.setState(originalUi, true)
    useTargets.setState(originalTargets, true)
    vi.unstubAllGlobals()
  }
})

it('可从连接设置确认、取消并重试 SSH 安装，成功后自动连接', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalTargets = useTargets.getState()
  const originalUi = useUi.getState()
  const originalSettingsDialog = useSettingsDialog.getState()
  const remote: SshTarget = {
    id: 'no-node', name: 'Windows 主机', kind: 'ssh', host: 'dev.example', username: 'dev', port: 22,
    auth: { kind: 'agent' }, autoConnectOnStartup: false,
  }
  const connect = vi.fn(async () => undefined)
  const detail = sshNodeInstallHint('Windows', '远端缺少 Node.js').message
  const rpc = vi.mocked(call)
  const fallback = rpc.getMockImplementation()!
  let rejectInstall: ((err: Error) => void) | undefined
  rpc.mockClear().mockImplementation(async (method, params) => {
    if (method === 'target.installNode') {
      if (rejectInstall) return { os: 'Windows', nodeVersion: 'v24.23.0' }
      return new Promise((_resolve, reject) => { rejectInstall = reject })
    }
    if (method === 'target.cancelNodeInstall') {
      rejectInstall?.(new BackendCallError('install_cancelled', '已取消安装 Node.js'))
      return true
    }
    return fallback(method, params)
  })
  useUi.setState({ sidebarCollapsed: false })
  useTargets.setState({
    targets: [LOCAL_TARGET, remote], selectedId: LOCAL_TARGET.id, loaded: true, connect,
    states: { local: { id: LOCAL_TARGET.id, state: 'ready' }, [remote.id]: { id: remote.id, state: 'error', detail } },
    load: vi.fn(async () => undefined), connectErrors: {},
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const dialog = () => document.querySelector('[role="dialog"]')!
  const button = (parent: ParentNode, label: string) => [...parent.querySelectorAll('button')]
    .find((item) => item.textContent?.trim() === label)!
  try {
    await act(() => root.render(<App />))
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="连接"]')!.click())
    await act(() => vi.dynamicImportSettled())
    const trigger = button(host, '通过 SSH 安装')
    expect(host.textContent).toContain('远端需要 Node.js')
    expect(host.textContent).not.toContain('winget install')

    await act(() => trigger.click())
    expect(dialog().textContent).toContain('dev@dev.example:22')
    await act(() => button(dialog(), '取消').click())
    expect(rpc).not.toHaveBeenCalledWith('target.installNode', expect.anything())
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger))

    await act(() => trigger.click())
    await act(() => button(dialog(), '安装 Node.js').click())
    const operation = rpc.mock.calls.find(([method]) => method === 'target.installNode')?.[1]
    expect(operation).toMatchObject({ id: remote.id, operationId: expect.any(String) })
    expect(dialog().textContent).toContain('正在连接远端主机…')
    await act(() => button(dialog(), '取消安装').click())
    expect(rpc).toHaveBeenCalledWith('target.cancelNodeInstall', { operationId: (operation as { operationId: string }).operationId })
    expect(dialog().textContent).toContain('已取消安装 Node.js')
    expect(connect).not.toHaveBeenCalled()

    await act(() => button(dialog(), '重试安装').click())
    expect(dialog()).toBeNull()
    expect(connect).toHaveBeenCalledExactlyOnceWith(remote.id, {})
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettingsDialog.setState(originalSettingsDialog, true)
    useUi.setState(originalUi, true)
    useTargets.setState(originalTargets, true)
    rpc.mockImplementation(fallback)
    vi.unstubAllGlobals()
  }
})

it.each([
  { label: '默认设置', general: {}, restoresRemote: false },
  { label: '升级前保存的设置', general: { autoConnectLast: true }, restoresRemote: false },
  { label: '明确开启恢复上次目标', general: { restoreLastTargetOnStartup: true }, restoresRemote: true },
  { label: '上次 SSH 主机关闭自动连接', general: { restoreLastTargetOnStartup: true }, restoresRemote: false, remoteDisabled: true },
])('$label，启动时连接本机和允许自动连接的 SSH 主机', async ({ general, restoresRemote, remoteDisabled }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalTargets = useTargets.getState()
  const originalSettings = useSettings.getState()
  const originalProjects = useProjects.getState()
  const originalCodex = useCodex.getState()
  const remote: SshTarget = { id: 'last-remote', name: '远程主机', kind: 'ssh', host: 'dev.example', username: 'dev', port: 22, auth: { kind: 'agent' } }
  const savedPassword: SshTarget = { ...remote, id: 'saved-password', auth: { kind: 'password' }, hasSavedSecret: true }
  const missingPassword: SshTarget = { ...remote, id: 'missing-password', auth: { kind: 'password' } }
  const targets = [LOCAL_TARGET, remoteDisabled ? { ...remote, autoConnectOnStartup: false } : remote, savedPassword, missingPassword]
  const savedKeys = ['qn-last-target', 'qn-sidebar-targets'].map((key) => [key, localStorage.getItem(key)] as const)
  localStorage.setItem('qn-last-target', remote.id)
  const rpc = vi.mocked(call)
  const fallback = rpc.getMockImplementation()!
  rpc.mockClear().mockImplementation(async (method, params) => {
    if (method === 'targets.list') return targets.map((target) => ({ ...target, connectionState: 'idle' }))
    if (method === 'settings.get') return { general }
    return fallback(method, params)
  })
  useTargets.setState(useTargets.getInitialState(), true)
  useSettings.setState(useSettings.getInitialState(), true)
  useProjects.setState(useProjects.getInitialState(), true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(<StrictMode><App /></StrictMode>))
    const connections = rpc.mock.calls.filter(([method]) => method === 'target.connect')
    expect(connections).toContainEqual(['target.connect', { id: LOCAL_TARGET.id }])
    expect(connections).toContainEqual(['target.connect', { id: savedPassword.id, startup: true }])
    expect(connections).toHaveLength(remoteDisabled ? 2 : 3)
    if (!remoteDisabled) expect(connections).toContainEqual(['target.connect', { id: remote.id, startup: true }])
    expect(useTargets.getState().selectedId).toBe(restoresRemote ? remote.id : LOCAL_TARGET.id)
    const projectLists = rpc.mock.calls.filter(([method]) => method === 'projects.list')
    expect(projectLists.filter(([, params]) => (params as { targetId?: string })?.targetId === LOCAL_TARGET.id)).toHaveLength(1)
    if (restoresRemote) expect(projectLists.filter(([, params]) => (params as { targetId?: string })?.targetId === remote.id)).toHaveLength(1)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(originalCodex, true)
    useProjects.setState(originalProjects, true)
    useSettings.setState(originalSettings, true)
    useTargets.setState(originalTargets, true)
    rpc.mockImplementation(fallback)
    savedKeys.forEach(([key, value]) => value === null ? localStorage.removeItem(key) : localStorage.setItem(key, value))
    vi.unstubAllGlobals()
  }
})

it.each([
  { label: '项目列表先于设置读完', targetId: LOCAL_TARGET.id, slow: 'settings.get' },
  { label: '项目列表晚于设置读完', targetId: LOCAL_TARGET.id, slow: 'projects.list' },
  { label: '对话在 SSH 主机上且未开启恢复上次目标', targetId: 'last-remote', slow: 'projects.list' },
])('重启后重新打开原对话并选中它的项目：$label', async ({ targetId, slow }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalTargets = useTargets.getState()
  const originalSettings = useSettings.getState()
  const originalProjects = useProjects.getState()
  const originalCodex = useCodex.getState()
  const remote: SshTarget = { id: 'last-remote', name: '远程主机', kind: 'ssh', host: 'dev.example', username: 'dev', port: 22, auth: { kind: 'agent' } }
  const project = (id: string, owner: string): Project => ({ id, targetId: owner, name: id, path: `/${id}`, lastOpenedAt: 1, trusted: true })
  const treeKey = `qn.projects.tree.${targetId}`
  const saved = { targetId, cwd: '/task', thread: { agent: 'codex', threadId: 'running' } }
  localStorage.setItem('qn-last-conversation', JSON.stringify(saved))
  // 上次打开的项目与对话所在项目不同，恢复项目不能盖掉对话。
  localStorage.setItem(treeKey, JSON.stringify({ projectId: 'other', collapsedIds: [] }))
  const rpc = vi.mocked(call)
  const fallback = rpc.getMockImplementation()!
  rpc.mockClear().mockImplementation(async (method, params) => {
    if (method === slow) await new Promise((resolve) => setTimeout(resolve, 20))
    if (method === 'targets.list') return [LOCAL_TARGET, remote].map((target) => ({ ...target, connectionState: 'idle' }))
    if (method === 'settings.get') return { general: {} }
    if (method === 'projects.list') {
      const owner = (params as { targetId: string }).targetId
      return [project('other', owner), project('task', owner)]
    }
    return fallback(method, params)
  })
  const openThread = vi.fn(async (threadId: string) => { useCodex.setState({ currentThreadId: threadId, currentAgent: 'codex' }) })
  useTargets.setState(useTargets.getInitialState(), true)
  useSettings.setState(useSettings.getInitialState(), true)
  useProjects.setState(useProjects.getInitialState(), true)
  useCodex.setState({ ...useCodex.getInitialState(), openThread }, true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(<StrictMode><App /></StrictMode>)
      await new Promise((resolve) => setTimeout(resolve, 80))
    })
    expect(openThread).toHaveBeenCalledExactlyOnceWith('running', 'codex', { restoreReadingPosition: true })
    expect(useTargets.getState().selectedId).toBe(targetId)
    expect(useProjects.getState().selectedId).toBe('task')
    expect(useCodex.getState()).toMatchObject({ currentTargetId: targetId, currentCwd: '/task', currentThreadId: 'running' })
    expect(JSON.parse(localStorage.getItem('qn-last-conversation')!)).toEqual(saved)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(originalCodex, true)
    useProjects.setState(originalProjects, true)
    useSettings.setState(originalSettings, true)
    useTargets.setState(originalTargets, true)
    rpc.mockImplementation(fallback)
    localStorage.removeItem('qn-last-conversation')
    localStorage.removeItem(treeKey)
    vi.unstubAllGlobals()
  }
})

it('终端对话占满主区时点网页链接，浏览器停在终端右侧，还原终端也不重新加载网页', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalCodex = useCodex.getState()
  const originalTargets = useTargets.getState()
  const originalPreview = useBrowserPreview.getState()
  const originalDock = useDock.getState()
  const originalTerminal = useTerminalDock.getState()
  const browserPreview: BrowserPreviewApi = {
    open: vi.fn(async () => true), openDocument: vi.fn(async () => true), setBounds: vi.fn(async () => {}), goBack: vi.fn(async () => {}), goForward: vi.fn(async () => {}), reload: vi.fn(async () => {}),
    zoom: vi.fn(async () => {}), setSelecting: vi.fn(async () => true), setMarkers: vi.fn(async () => {}), close: vi.fn(async () => {}),
    onEvent: () => () => {},
  }
  vi.stubGlobal('qn', { browserPreview, requestPort: vi.fn(), version: async () => '0.0.0', setTheme: vi.fn() })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const chat = () => host.querySelector<HTMLElement>('main[data-chat-find-scope]')!
  const browser = () => host.querySelector<HTMLElement>('section[aria-label="浏览器"]')
  const hidden = (element: Element) => !!element.closest('.hidden')
  try {
    useTargets.setState({ targets: [LOCAL_TARGET], loaded: true, selectedId: 'local', load: async () => {}, connectOnStartup: vi.fn() })
    useCodex.setState({ currentTargetId: 'local', currentAgent: 'pi', currentThreadId: null, currentCwd: null, sideChats: {} })
    useDock.setState({ view: 'chat', tool: null, picker: false })
    const scope = currentTerminalScope(useCodex.getState())
    useTerminalDock.setState({ openScopes: new Set([scope]), preferences: { [scope]: { expanded: true } } })
    await act(() => root.render(<App />))
    expect(hidden(chat())).toBe(true)

    await act(async () => {
      expect(openBrowserPreviewLink('https://example.com/preview')).toBe(true)
      await import('./features/browserPreview')
    })
    const panel = browser()!
    const terminal = host.querySelector<HTMLElement>('#qn-terminal-panel')!
    expect(useTerminalDock.getState().preferences[scope]?.expanded).toBe(true)
    expect(hidden(panel)).toBe(false)
    expect(hidden(terminal)).toBe(false)
    expect(hidden(chat())).toBe(true)
    expect(terminal.parentElement!.classList.contains('flex-col')).toBe(false)
    expect(browserPreview.open).toHaveBeenCalledOnce()

    // 手动还原终端后回到上下布局，网页沿用同一个视图。
    await act(() => useTerminalDock.getState().remember(scope, { expanded: false }))
    expect(hidden(chat())).toBe(false)
    expect(browser()).toBe(panel)
    expect(browserPreview.open).toHaveBeenCalledOnce()
    await act(() => useTerminalDock.getState().remember(scope, { expanded: true }))

    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="关闭浏览器"]')!.click())
    expect(browser()).toBeNull()
    expect(useTerminalDock.getState().preferences[scope]?.expanded).toBe(true)
    expect(hidden(chat())).toBe(true)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(originalCodex, true)
    useTargets.setState(originalTargets, true)
    useBrowserPreview.setState(originalPreview, true)
    useDock.setState(originalDock, true)
    useTerminalDock.setState(originalTerminal, true)
    vi.unstubAllGlobals()
  }
})
