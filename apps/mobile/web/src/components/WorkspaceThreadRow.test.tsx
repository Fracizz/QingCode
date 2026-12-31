// @vitest-environment jsdom
import { saveTerminalDraft } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { publishProjectTerminals, useAgentTerminals } from '../agentTerminals'
import { useApp } from '../store'
import * as client from '../client'
import { useTerminalLaunch } from '../terminalLaunch'
import { clearToasts, useToasts } from '../toast'
import type { Connection } from '../types'
import { draftKey } from '../state'
import { ARCHIVE_ACTION_WIDTH } from '../threadSwipe'
import { threadPreferenceKey, useWorkspace, type WorkspaceThread } from '../workspace'
import { WorkspaceThreadRow } from './WorkspaceHome'

it.each([
  { agent: 'codex', mode: 'chat' },
  { agent: 'claude', mode: 'chat' },
  { agent: 'pi', mode: 'chat' },
  { agent: 'codex', mode: 'running' },
  { agent: 'claude', mode: 'running' },
  { agent: 'pi', mode: 'exited' },
  { agent: 'claude', mode: 'terminalOnly' },
] as const)('列表分支按来源打开对话或终端（$agent，$mode）', async ({ agent, mode }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const dialog = HTMLDialogElement.prototype
  const dialogMethods = ['showModal', 'close'] as const
  const descriptors = dialogMethods.map((method) => Object.getOwnPropertyDescriptor(dialog, method))
  for (const method of dialogMethods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  const app = useApp.getState()
  const forkConversation = vi.fn().mockResolvedValue(true)
  const previousLaunch = useTerminalLaunch.getState()
  const previousTerminals = useAgentTerminals.getState()
  const project = { id: 'project', targetId: 'remote', path: '/project', name: '项目', lastOpenedAt: 0 }
  const thread: WorkspaceThread = {
    id: 'source', targetId: project.targetId, projectId: project.id, agent, title: '历史对话', preview: '', cwd: project.path, updatedAt: 0,
  }
  const host = document.createElement('div')
  const root = createRoot(host)
  const onOpen = vi.fn()
  const branchButton = () => [...host.querySelectorAll<HTMLButtonElement>('dialog button')]
    .find((button) => button.textContent === '在终端中创建分支')
  const chatButton = () => [...host.querySelectorAll<HTMLButtonElement>('dialog button')]
    .find((button) => button.textContent === '从此聊天创建新分支')
  const settings = { defaultAgent: 'codex', agents: {}, agentTerminals: true, terminalEnabled: true,
    claudeDefaultView: mode === 'terminalOnly' ? undefined : 'sdk' } as const
  try {
    await act(() => {
      useApp.setState({ activeId: 'desktop', eventsConnected: true, forkConversation, agentSettings: { ...settings, terminalEnabled: false } })
      if (mode === 'running' || mode === 'exited') publishProjectTerminals('desktop', project, [{
        termId: 'original-terminal', cwd: project.path, shell: '/bin/sh', args: [], pid: 1,
        backend: 'python', supportsResize: false, alive: mode === 'running', lastSeq: 0, cols: 80, rows: 20, startedAt: 1,
        agent: { kind: agent, sessionId: thread.id },
      }])
      root.render(<WorkspaceThreadRow thread={thread} project={project} onOpen={onOpen} />)
    })
    if (mode === 'running') expect(host.querySelector('[aria-label="在终端中运行，点按转到终端"]')).toBeTruthy()
    await act(() => host.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click())
    expect(branchButton()).toBeUndefined()
    expect(!!chatButton()).toBe(mode === 'chat')
    await act(() => useApp.setState({ agentSettings: { ...settings, agents: { remote: { [agent]: { enabled: false } } } } }))
    expect(branchButton() ?? chatButton()).toBeUndefined()
    await act(() => useApp.setState({ agentSettings: settings, eventsConnected: false }))
    expect((branchButton() ?? chatButton())?.disabled).toBe(true)
    await act(() => useApp.setState({ eventsConnected: true }))
    if (mode === 'chat') {
      expect(branchButton()).toBeUndefined()
      await act(() => chatButton()!.click())
      expect(forkConversation).toHaveBeenCalledExactlyOnceWith({ thread, project })
      expect(useTerminalLaunch.getState().request).toBe(previousLaunch.request)
    } else {
      expect(chatButton()).toBeUndefined()
      await act(() => branchButton()!.click())
      expect(forkConversation).not.toHaveBeenCalled()
      expect(useTerminalLaunch.getState().request).toMatchObject({
        desktopId: 'desktop', project, launch: { kind: agent, from: thread.id, fork: true },
      })
      expect(useTerminalLaunch.getState().request?.launch?.forkName)
        .toBe(agent === 'codex' ? undefined : '历史对话（分支）')
      expect(useTerminalLaunch.getState().request?.focus).toBeUndefined()
    }
    expect(host.querySelector('dialog')).toBeNull()
    expect(onOpen).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    clearToasts()
    useApp.setState(app)
    useTerminalLaunch.setState(previousLaunch)
    useAgentTerminals.setState(previousTerminals)
    dialogMethods.forEach((method, index) => {
      const descriptor = descriptors[index]
      if (descriptor) Object.defineProperty(dialog, method, descriptor)
      else Reflect.deleteProperty(dialog, method)
    })
    vi.unstubAllGlobals()
  }
})

it.each([
  { agent: 'codex', path: '/home/demo/.codex/sessions/session.jsonl', retry: false },
  { agent: 'codex', path: null, retry: false },
  { agent: 'pi', path: 'D:\\pi sessions\\thread.jsonl', retry: true },
  { agent: 'claude', path: '/home/demo/.claude/projects/-project/native-session.jsonl', retry: false },
] as const)('在列表菜单读取 $agent 对话存储路径 $path', async ({ agent, path, retry }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const app = useApp.getState()
  const readStoragePath = vi.fn().mockResolvedValue(path)
  const writeText = vi.fn().mockResolvedValue(undefined)
  if (retry) writeText.mockRejectedValueOnce(new DOMException('Requires a user gesture', 'NotAllowedError'))
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  const dialogMethods = Object.entries({
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  }).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name)
    Object.defineProperty(HTMLDialogElement.prototype, name, { configurable: true, value })
    return { name, descriptor }
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const thread: WorkspaceThread = {
    id: 'thread', targetId: 'remote', projectId: 'project', agent, title: '历史对话', preview: '', cwd: '/project', updatedAt: 0,
  }
  const onOpen = vi.fn()
  const copy = () => [...host.querySelectorAll('dialog button')].find((item) => item.textContent === '复制对话存储路径') as HTMLButtonElement | undefined
  try {
    useApp.setState({ activeId: 'desktop', readStoragePath })
    await act(() => root.render(<WorkspaceThreadRow thread={thread} onOpen={onOpen} />))
    await act(() => host.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click())
    await act(() => copy()!.click())
    expect(readStoragePath).toHaveBeenCalledExactlyOnceWith('remote', thread)
    if (!path) {
      expect(writeText).not.toHaveBeenCalled()
      expect(useToasts.getState().items).toContainEqual(expect.objectContaining({ message: '当前对话没有可用的存储路径', tone: 'warn' }))
      return
    }
    if (retry) {
      expect(useToasts.getState().items).toContainEqual(expect.objectContaining({ tone: 'error' }))
      await act(() => copy()!.click())
      expect(readStoragePath).toHaveBeenCalledTimes(1)
    }
    expect(writeText).toHaveBeenLastCalledWith(path)
    expect(host.querySelector('dialog')).toBeNull()
    expect(useToasts.getState().items).toContainEqual(expect.objectContaining({ message: '已复制对话存储路径', tone: 'ok' }))
    expect(onOpen).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    clearToasts()
    for (const { name, descriptor } of dialogMethods) {
      if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
    }
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
    else Reflect.deleteProperty(navigator, 'clipboard')
    useApp.setState({ activeId: app.activeId, readStoragePath: app.readStoragePath })
    vi.unstubAllGlobals()
  }
})

it('按标题和摘要各自的宽度隐藏被截断的重复摘要，调整宽度后恢复', async () => {
  const shared = '[image.png] 主题适配 评估方案'
  const thread: WorkspaceThread = {
    id: 'thread', title: `${shared}设计细节和验收`, preview: `${shared} 红框部分没对齐`, cwd: '/project', updatedAt: 0,
    targetId: 'local', projectId: 'project', agent: 'codex',
  }
  const host = document.createElement('div')
  const root = createRoot(host)
  const widthOf = (text: string) => [...text].length * 10
  let titleWidth = widthOf(shared + '…')
  let previewWidth = widthOf(thread.preview)
  let resize: () => void = () => {}
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    constructor(update: () => void) { resize = update }
    observe() {}
    disconnect() {}
  })
  const clientWidth = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('qn-thread-preview') ? previewWidth : titleWidth
  })
  const scrollWidth = vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
    return widthOf(this.textContent ?? '')
  })
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
    font: '', measureText: (text: string) => ({ width: widthOf(text) }),
  }) as CanvasRenderingContext2D)

  try {
    const onOpen = vi.fn()
    await act(() => root.render(<WorkspaceThreadRow thread={thread} onOpen={onOpen} />))
    const preview = host.querySelector('.qn-thread-preview')!
    expect(preview.getAttribute('aria-hidden')).toBe('true')

    titleWidth = widthOf(shared + '设…')
    await act(() => resize())
    expect(preview.getAttribute('aria-hidden')).toBeNull()

    // 预览里的空格后面的字也必须能显示，只露出空格时仍是重复的。
    previewWidth = widthOf(shared + ' …')
    await act(() => resize())
    expect(preview.getAttribute('aria-hidden')).toBe('true')

    await act(() => root.render(<WorkspaceThreadRow thread={{ ...thread, preview: '独立的首条消息' }} onOpen={onOpen} />))
    expect(preview.getAttribute('aria-hidden')).toBeNull()
    expect(preview.textContent).toBe('独立的首条消息')
  } finally {
    await act(() => root.unmount())
    context.mockRestore()
    scrollWidth.mockRestore()
    clientWidth.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('左滑后第一次轻点归档立即提交，滚动和补发的 click 不会重复提交', async () => {
  const app = useApp.getState()
  const thread: WorkspaceThread = {
    id: 'thread', title: '历史对话', preview: '', cwd: '/project', updatedAt: 0,
    targetId: 'local', projectId: 'project', agent: 'codex',
  }
  let finishArchive!: () => void
  const reply = new Promise<void>((resolve) => { finishArchive = resolve })
  const archiveConversation = vi.fn().mockReturnValueOnce(reply).mockResolvedValue(undefined)
  const onOpen = vi.fn()
  useApp.setState({ activeId: 'desktop', archiveConversation })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const hitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')

  function touch(button: HTMLButtonElement, type: string, x: number, y: number) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y })
    Object.assign(event, { pointerType: 'touch', pointerId: 1, isPrimary: true })
    button.dispatchEvent(event)
  }

  try {
    await act(() => root.render(<WorkspaceThreadRow thread={thread} onOpen={onOpen} />))
    const [row, archive] = host.querySelectorAll('button')
    if (!row || !archive) throw new Error('缺少对话或归档按钮')
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => archive })

    await act(() => {
      row.focus()
      touch(row, 'pointerdown', 190, 30)
      touch(row, 'pointermove', 100, 30)
      touch(row, 'pointerup', 100, 30)
    })
    expect(row.style.transform).toBe(`translateX(-${ARCHIVE_ACTION_WIDTH}px)`)

    await act(() => {
      touch(archive, 'pointerdown', 190, 30)
      touch(archive, 'pointermove', 190, 55)
      touch(archive, 'pointerup', 190, 30)
    })
    expect(archiveConversation).toHaveBeenCalledTimes(0)

    await act(() => {
      touch(archive, 'pointerdown', 190, 30)
      row.blur()
    })
    expect(row.style.transform).toBe(`translateX(-${ARCHIVE_ACTION_WIDTH}px)`)
    await act(() => touch(archive, 'pointerup', 190, 30))
    expect(archiveConversation).toHaveBeenCalledExactlyOnceWith('local', thread)
    expect(archive.textContent).toBe('归档中…')
    expect(onOpen).toHaveBeenCalledTimes(0)

    await act(async () => finishArchive())
    await act(() => {
      archive.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    expect(archiveConversation).toHaveBeenCalledTimes(1)

    await act(() => {
      archive.focus()
      archive.click()
    })
    expect(archiveConversation).toHaveBeenCalledTimes(2)
  } finally {
    finishArchive()
    await act(() => root.unmount())
    host.remove()
    if (hitTest) Object.defineProperty(document, 'elementFromPoint', hitTest)
    else Reflect.deleteProperty(document, 'elementFromPoint')
    useApp.setState({ activeId: app.activeId, archiveConversation: app.archiveConversation })
    vi.unstubAllGlobals()
  }
})

it.each([
  { agent: 'codex', source: 'list' },
  { agent: 'claude', source: 'preference' },
  { agent: 'pi', source: 'preference' },
] as const)('分支对话在时间旁显示分支标记（$agent，来源 $source）', async ({ agent, source }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const thread: WorkspaceThread = {
    id: 'branch', title: '原对话 (2)', preview: '', cwd: '/project', updatedAt: 0,
    targetId: 'local', projectId: 'project', agent,
  }
  const previous = { app: useApp.getState().activeId, connections: useApp.getState().connections, preferences: useWorkspace.getState().preferences }
  const host = document.createElement('div')
  const root = createRoot(host)
  const marker = () => host.querySelector('[aria-label="聊天分支"].lucide-git-branch')

  try {
    await act(() => root.render(<WorkspaceThreadRow thread={thread} onOpen={() => {}} />))
    expect(marker()).toBeNull()
    if (source === 'list') {
      await act(() => root.render(<WorkspaceThreadRow thread={{ ...thread, forkedFrom: 'source' }} onOpen={() => {}} />))
    } else {
      await act(() => {
        // 偏好只对证书指纹一致的电脑生效。
        useApp.setState({ activeId: 'desktop', connections: [{ id: 'desktop', fp: 'fp' } as Connection] })
        useWorkspace.setState({ preferences: { desktop: {
          fp: 'fp', projectOrders: {}, threads: { [threadPreferenceKey('local', agent, 'branch')]: { forked: true } },
        } } })
      })
    }
    expect(marker()).toBeTruthy()
  } finally {
    await act(() => root.unmount())
    useApp.setState({ activeId: previous.app, connections: previous.connections })
    useWorkspace.setState({ preferences: previous.preferences })
    vi.unstubAllGlobals()
  }
})

it('shows Git details only for linked worktrees and removes them on disconnect', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const app = useApp.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const connection = { id: 'a', fp: 'f', name: 'A', desktopName: 'A', host: 'host', port: 1, createdAt: 0 }
  const project = { id: 'p', targetId: 'remote', path: '/repo', name: 'P', lastOpenedAt: 0 }
  const worktree = { ...project, id: 'worktree', path: '/worktrees/topic' }
  const rpc = vi.spyOn(client, 'serverRpc').mockImplementation(async (_connection, request) => {
    if (request.method !== 'git.workspaceInfo') return { status: null }
    const { cwd } = request.params as { cwd: string }
    return cwd === project.path ? { root: cwd, branch: 'main', linked: false } : { root: cwd, branch: null, linked: true }
  })
  const render = (trusted: boolean) => root.render(<>
    {(['claude', 'codex', 'pi'] as const).map((agent) => <WorkspaceThreadRow key={agent}
      thread={{ id: agent, targetId: 'remote', projectId: worktree.id, agent, title: agent, preview: '', cwd: worktree.path, updatedAt: 0 }}
      project={{ ...worktree, trusted }} onOpen={() => {}} />)}
    <WorkspaceThreadRow thread={{ id: 'primary', targetId: 'remote', projectId: project.id,
      agent: 'codex', title: 'Primary', preview: '', cwd: project.path, updatedAt: 0 }}
      project={{ ...project, trusted }} onOpen={() => {}} />
  </>)
  const dialog = HTMLDialogElement.prototype
  const methods = ['showModal', 'close'] as const
  const descriptors = methods.map((name) => Object.getOwnPropertyDescriptor(dialog, name))
  for (const name of methods) Object.defineProperty(dialog, name, { configurable: true, value: vi.fn() })
  try {
    useApp.setState({ activeId: 'a', connections: [connection], eventsConnected: true,
      targetStates: { remote: { id: 'remote', state: 'ready' } } })
    await act(() => render(false))
    expect(rpc).not.toHaveBeenCalled()
    await act(() => render(true))
    expect(rpc).toHaveBeenCalledTimes(2)
    for (const { path } of [worktree, project]) {
      expect(rpc).toHaveBeenCalledWith(connection, { targetId: 'remote', method: 'git.workspaceInfo', params: { cwd: path } })
    }
    expect(host.querySelectorAll('[aria-label="Git 关联工作树"]')).toHaveLength(3)
    expect(host.querySelector('[aria-label="Git 仓库"]')).toBeNull()
    await act(() => host.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click())
    const dialogs = () => [...host.querySelectorAll('dialog')].map((dialog) => dialog.textContent)
    expect(dialogs()).toEqual([expect.stringContaining('分离 HEAD')])
    expect(dialogs()[0]).toContain(worktree.path)
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="Primary 的对话操作"]')!.click())
    expect(dialogs()[1]).toContain('Primary')
    expect(dialogs()[1]).not.toContain('Git 仓库')
    await act(() => useApp.setState({ eventsConnected: false }))
    expect(host.querySelector('[aria-label="Git 关联工作树"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    methods.forEach((name, index) => {
      const descriptor = descriptors[index]
      if (descriptor) Object.defineProperty(dialog, name, descriptor)
      else Reflect.deleteProperty(dialog, name)
    })
    rpc.mockRestore()
    useApp.setState(app)
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('marks the %s chat with an unsent chat or terminal draft unless it is open', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const app = useApp.getState()
  const terminals = useAgentTerminals.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const connection = { id: 'a', fp: 'f', name: 'A', desktopName: 'A', host: 'host', port: 1, createdAt: 0 }
  const project = { id: 'p', targetId: 'remote', path: '/repo', name: 'P', lastOpenedAt: 0 }
  const thread: WorkspaceThread = { id: 'chat', targetId: 'remote', projectId: 'p', agent, title: 'Chat', preview: '', cwd: '/repo', updatedAt: 0 }
  const render = (selected = false) => act(() => root.render(<WorkspaceThreadRow thread={thread} project={project} selected={selected} onOpen={() => {}} />))
  const mark = () => host.querySelector('[role="img"][aria-label="有未发送的草稿"]')
  const scope = `any:1:${JSON.stringify(['term', thread.id])}`
  try {
    useApp.setState({ activeId: 'a', connections: [connection], draftKeys: [] })
    await render()
    expect(mark()).toBeNull()
    await act(() => useApp.setState({ draftKeys: [draftKey('a', 'remote', 'p', agent, thread.id, 'f')] }))
    expect(mark()).toBeTruthy()
    await render(true)
    expect(mark()).toBeNull()
    await render()
    await act(() => useApp.setState({ draftKeys: [] }))
    expect(mark()).toBeNull()
    await act(() => {
      publishProjectTerminals('a', project, [{
        termId: 'term', cwd: '/repo', shell: '/bin/sh', args: [], pid: 1, backend: 'python', supportsResize: false,
        alive: true, lastSeq: 0, cols: 80, rows: 20, startedAt: 1, agent: { kind: agent, sessionId: thread.id },
      }])
      saveTerminalDraft(scope, { text: 'typed', files: [] })
    })
    expect(mark()).toBeTruthy()
    await act(() => saveTerminalDraft(scope, { text: '', files: [] }))
    expect(mark()).toBeNull()
  } finally {
    await act(() => root.unmount())
    saveTerminalDraft(scope, { text: '', files: [] })
    useApp.setState(app)
    useAgentTerminals.setState(terminals)
    vi.unstubAllGlobals()
  }
})
