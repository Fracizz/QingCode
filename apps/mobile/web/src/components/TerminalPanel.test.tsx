// @vitest-environment jsdom
import type { TermInfo } from '@qn/protocol'
import { act, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useAgentTerminals } from '../agentTerminals'
import { projectRpc } from '../projectApi'
import { useApp } from '../store'
import { launchTerminal, closeTerminalLaunch, useTerminalLaunch } from '../terminalLaunch'
import { deliverTerminalEvent } from '../terminalEvents'
import { useWorkspace } from '../workspace'
import { TerminalPanel } from './TerminalPanel'

vi.mock('../projectApi', () => ({ projectRpc: vi.fn() }))
const screenMode = vi.hoisted(() => ({ fullscreen: false }))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 20
    options = { disableStdin: true }
    unicode = { activeVersion: '' }
    modes = { applicationCursorKeysMode: true, mouseTrackingMode: screenMode.fullscreen ? 'vt200' : 'none' }
    buffer = { active: { type: screenMode.fullscreen ? 'alternate' : 'normal', baseY: 0, viewportY: 0 } }
    parser = { registerOscHandler() { return { dispose() {} } } }
    loadAddon() {}
    open() {}
    dispose() {}
    onData() { return { dispose() {} } }
    onBinary() { return { dispose() {} } }
    onScroll() { return { dispose() {} } }
    onResize() { return { dispose() {} } }
    onWriteParsed() { return { dispose() {} } }
  },
}))

function mockDialog() {
  const dialog = HTMLDialogElement.prototype
  const dialogMethods = ['showModal', 'close'] as const
  const descriptors = dialogMethods.map((method) => Object.getOwnPropertyDescriptor(dialog, method))
  for (const method of dialogMethods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  return () => {
    dialogMethods.forEach((method, index) => {
      const descriptor = descriptors[index]
      if (descriptor) Object.defineProperty(dialog, method, descriptor)
      else Reflect.deleteProperty(dialog, method)
    })
  }
}

it.each(['claude', 'codex', 'pi'] as const)('%s 点击即开始创建，页面挂载和重连都不重复创建', async (kind) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const project = { id: 'project', targetId: 'local', path: '/work', name: 'Work', lastOpenedAt: 1 }
  const launch = kind === 'claude' ? { kind, newChat: true as const } : { kind }
  const created: TermInfo = {
    termId: 'created', cwd: project.path, shell: '/bin/sh', args: [], pid: 1, agent: launch,
    backend: 'python', supportsResize: false, alive: true, lastSeq: 0, cols: 80, rows: 20, startedAt: 1,
  }
  const opening = Promise.withResolvers<TermInfo>()
  const listing = Promise.withResolvers<{ terminals: TermInfo[] }>()
  const rpc = vi.mocked(projectRpc).mockImplementation(async (_, method) => {
    if (method === 'mobile.term.list') return listing.promise
    if (method === 'mobile.term.open') return opening.promise
    if (method === 'mobile.term.attach') return { ...created, mode: 'replay', chunks: [] }
    return {}
  })
  const count = (name: string) => rpc.mock.calls.filter(([, method]) => method === name).length
  const root = createRoot(document.createElement('div'))
  try {
    useApp.setState({ activeId: 'desktop', eventsConnected: true, targetStates: { local: { id: 'local', state: 'ready' } } })
    launchTerminal('desktop', project, launch)
    expect(count('mobile.term.open')).toBe(1)
    const request = useTerminalLaunch.getState().request!
    await act(() => root.render(<TerminalPanel project={project} launch={launch} opening={request.opening} />))
    await act(() => useApp.setState({ eventsConnected: false }))
    await act(() => useApp.setState({ eventsConnected: true }))
    await act(() => opening.resolve(created))
    expect(count('mobile.term.attach')).toBe(1)
    await act(() => listing.resolve({ terminals: [created] }))
    expect(count('mobile.term.list')).toBe(2)
    expect(count('mobile.term.open')).toBe(1)
    expect(count('mobile.term.attach')).toBe(1)
  } finally {
    await act(() => root.unmount())
    closeTerminalLaunch()
    useApp.setState(initial, true)
    rpc.mockReset()
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})

it('手机自定义键两帧都标记为快捷键，正文被拒时不补发回车', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const project = { id: 'shortcuts', targetId: 'local', path: '/work', name: 'Work', lastOpenedAt: 1 }
  const terminal: TermInfo = {
    termId: 'codex', cwd: project.path, shell: 'codex', args: [], pid: 1, agent: { kind: 'codex' },
    backend: 'python', supportsResize: false, alive: true, lastSeq: 0, cols: 80, rows: 20, startedAt: 1,
  }
  let blocked = true
  const request = vi.mocked(projectRpc).mockImplementation(async (_project, method, params) => {
    if (method === 'mobile.term.list') return { terminals: [terminal] }
    if (method === 'mobile.term.attach') return { ...terminal, mode: 'replay', chunks: [] }
    if (method === 'mobile.term.write') {
      if (blocked) throw new Error('请先在终端选择是否恢复已暂停的目标')
      return { acceptedBytes: atob(String(params?.data)).length }
    }
    return {}
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  const press = () => host.querySelector<HTMLButtonElement>('[aria-label="发送 hello ↵"]')!.click()
  const writes = () => request.mock.calls.filter(([, method]) => method === 'mobile.term.write').map(([, , params]) => params)
  const body = { termId: 'codex', data: btoa('hello'), shortcut: true }
  try {
    await act(() => {
      useApp.setState({ activeId: 'desktop', eventsConnected: true, agentSettings: {
        agents: {}, defaultAgent: 'codex', terminalKeys: [{ name: '', text: 'hello', enter: true }],
      } })
      root.render(<TerminalPanel project={project} />)
    })
    vi.useFakeTimers()
    await act(press)
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(writes()).toEqual([body])
    blocked = false
    await act(press)
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(writes()).toEqual([body, body, { termId: 'codex', data: btoa('\r'), shortcut: true }])
  } finally {
    vi.useRealTimers()
    await act(() => root.unmount())
    useApp.setState(initial, true)
    request.mockReset()
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})

it('打开时接回终端，可显式新建和切换，重开时接回上次选中的终端', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const restoreDialog = mockDialog()
  const initial = useApp.getState()
  localStorage.clear()
  const project = { id: 'project', targetId: 'local', path: '/work', name: 'Work', lastOpenedAt: 1 }
  const existing: TermInfo = {
    termId: 'old', cwd: project.path, shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: false, alive: true, lastSeq: 0,
    cols: 80, rows: 20, startedAt: 1,
  }
  const created = { ...existing, termId: 'new', startedAt: 2 }
  const tabs = [existing]
  const request = vi.mocked(projectRpc).mockImplementation(async (_project, method, params) => {
    if (method === 'mobile.term.list') return { terminals: [...tabs] }
    if (method === 'mobile.term.open') {
      tabs.push(created)
      return created
    }
    if (method === 'mobile.term.attach') return { ...(params?.termId === existing.termId ? existing : created), mode: 'replay', chunks: [] }
    if (method === 'mobile.term.write') return { acceptedBytes: atob(String(params?.data)).length }
    return {}
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  const picker = () => host.querySelector<HTMLButtonElement>('button[aria-label="切换终端"]')!
  const pickerName = () => picker().querySelector('.qn-terminal-picker-label > .truncate')?.textContent

  try {
    await act(() => {
      useApp.setState({ activeId: 'desktop', eventsConnected: true })
      root.render(<StrictMode><TerminalPanel project={project} /></StrictMode>)
    })
    expect(pickerName()).toBe('sh 1')
    expect(host.querySelector('[aria-label="终端视图"]')).toBeNull()
    expect(request).toHaveBeenCalledWith(project, 'mobile.term.attach', { termId: 'old', sinceSeq: 0 }, 'desktop')
    expect(request.mock.calls.filter(([, method]) => method === 'mobile.term.open')).toHaveLength(0)

    // 电脑迟迟未返回时要有等待提示，且悬浮显示，不挤动原终端。
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const reply = request.getMockImplementation()!
    request.mockImplementation(async (...args) => {
      if (args[1] === 'mobile.term.open') await gate
      return reply(...args)
    })
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="新建终端"]')!.click())
    expect(pickerName()).toBe('sh 1')
    expect(host.querySelector('.qn-terminal-creating')?.textContent).toBe('正在新建终端…')
    await act(async () => release())
    expect(host.textContent).not.toContain('正在新建终端…')
    expect(pickerName()).toBe('sh 2')
    expect(request).toHaveBeenCalledWith(project, 'mobile.term.attach', { termId: 'new', sinceSeq: 0 }, 'desktop')

    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="发送 上方向键"]')!.click())
    expect(request).toHaveBeenCalledWith(project, 'mobile.term.write', { termId: 'new', data: btoa('\x1bOA'), shortcut: false }, 'desktop')

    await act(() => picker().click())
    const options = [...host.querySelectorAll<HTMLButtonElement>('dialog button[aria-pressed]')]
    expect(options.map((option) => [option.textContent, option.getAttribute('aria-pressed')])).toEqual([
      ['sh 1sh', 'false'], ['sh 2sh', 'true'],
    ])
    await act(() => options[0]!.click())
    expect(host.querySelector('dialog')).toBeNull()
    expect(pickerName()).toBe('sh 1')
    expect(request).toHaveBeenCalledWith(project, 'mobile.term.attach', { termId: 'old', sinceSeq: 0 }, 'desktop')

    await act(() => useApp.setState({ eventsConnected: false }))
    await act(() => useApp.setState({ eventsConnected: true }))
    expect(pickerName()).toBe('sh 1')
    await act(() => picker().click())
    await act(() => host.querySelectorAll<HTMLButtonElement>('dialog button[aria-pressed]')[1]!.click())
    await act(() => root.render(null))
    await act(() => root.render(<StrictMode><TerminalPanel project={project} /></StrictMode>))
    expect(request.mock.calls.filter(([, method]) => method === 'mobile.term.open')).toHaveLength(1)
    expect(pickerName()).toBe('sh 2')
  } finally {
    await act(() => root.unmount())
    useApp.setState(initial, true)
    request.mockReset()
    localStorage.clear()
    vi.unstubAllGlobals()
    restoreDialog()
  }
})

it('新建面板打开后断线或重读列表时说明原因，恢复后可直接点击', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const restoreDialog = mockDialog()
  const initial = useApp.getState()
  localStorage.clear()
  const project = { id: 'project', targetId: 'local', path: '/work', name: 'Work', lastOpenedAt: 1 }
  const existing: TermInfo = {
    termId: 'old', cwd: project.path, shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: false, alive: true, lastSeq: 0, cols: 80, rows: 20, startedAt: 1,
  }
  let listing: PromiseWithResolvers<{ terminals: TermInfo[] }> | undefined
  const request = vi.mocked(projectRpc).mockImplementation(async (_project, method) => {
    if (method === 'mobile.term.list') return listing ? listing.promise : { terminals: [existing] }
    if (method === 'mobile.term.open') return { ...existing, termId: 'new', startedAt: 2 }
    if (method === 'mobile.term.attach') return { ...existing, mode: 'replay', chunks: [] }
    return {}
  })
  const opens = () => request.mock.calls.filter(([, method]) => method === 'mobile.term.open')
  const host = document.createElement('div')
  const root = createRoot(host)
  const start = () => [...host.querySelectorAll('button')].find((button) => button.textContent?.startsWith('在终端中启动 Claude'))
  try {
    await act(async () => {
      useApp.setState({
        activeId: 'desktop', eventsConnected: true,
        agentSettings: { defaultAgent: 'claude', agentTerminals: true, terminalEnabled: true, agents: { local: { claude: { enabled: true } } } },
      })
      root.render(<TerminalPanel project={project} />)
    })
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="新建终端"]')!.click())
    expect(start()?.disabled).toBe(false)
    expect(host.textContent).not.toContain('连接已中断')

    await act(() => useApp.setState({ eventsConnected: false }))
    expect(start()?.disabled).toBe(true)
    expect(host.textContent).toContain('连接已中断，恢复后即可新建。')

    listing = Promise.withResolvers()
    await act(() => useApp.setState({ eventsConnected: true }))
    expect(start()?.disabled).toBe(true)
    expect(host.textContent).toContain('正在刷新终端列表…')

    // 重读失败时原因和重试入口也要出现在面板里，页面上的提示被面板遮住。
    await act(async () => listing!.reject(new Error('读取终端超时')))
    expect(start()?.disabled).toBe(true)
    const dialog = start()!.closest('dialog')!
    expect(dialog.textContent).toContain('读取终端超时')
    listing = undefined
    await act(async () => [...dialog.querySelectorAll('button')].find((button) => button.textContent === '重试')!.click())
    expect(start()?.disabled).toBe(false)
    expect(host.textContent).not.toContain('正在刷新终端列表…')
    expect(opens()).toHaveLength(0)
    await act(async () => start()!.click())
    expect(opens()).toHaveLength(1)
    expect(start()).toBeUndefined()
  } finally {
    await act(() => root.unmount())
    useApp.setState(initial, true)
    request.mockReset()
    localStorage.clear()
    vi.unstubAllGlobals()
    restoreDialog()
  }
})

it.each(['运行中', '已退出', '续接回包丢失'])('按最新终端列表打开 Claude 原会话（%s）', async (status) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const project = { id: 'resume', targetId: 'local', path: '/work', name: 'Work', lastOpenedAt: 1 }
  const sessionId = 'session'
  const alive = status === '运行中'
  const terminal: TermInfo = {
    termId: 'previous', cwd: project.path, shell: 'claude', args: [], pid: 1,
    backend: 'python', supportsResize: true, alive, lastSeq: 0, cols: 80, rows: 20, startedAt: 1,
    agent: { kind: 'claude', sessionId },
  }
  const resumed = { ...terminal, termId: 'resumed', alive: true, startedAt: 2 }
  const unrelated = { ...terminal, termId: 'other', alive: true, agent: { kind: 'claude', sessionId: 'other' } }
  const terminals = [unrelated, terminal]
  const request = vi.mocked(projectRpc).mockImplementation(async (_project, method) => {
    if (method === 'mobile.term.list') return { terminals: [...terminals] }
    if (method === 'mobile.term.open') {
      terminals.push(resumed)
      if (status === '续接回包丢失') throw new Error('network')
      return resumed
    }
    if (method === 'mobile.term.attach') return { ...(alive ? terminal : resumed), mode: 'replay', chunks: [] }
    return {}
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  const launch = { kind: 'claude', from: sessionId } as const
  try {
    await act(async () => {
      useApp.setState({ activeId: 'desktop', eventsConnected: true })
      root.render(<StrictMode><TerminalPanel project={project} launch={launch} /></StrictMode>)
    })
    if (status === '续接回包丢失') {
      const retry = [...host.querySelectorAll('button')].find((button) => button.textContent === '重试')!
      await act(async () => retry.click())
    }
    const opened = request.mock.calls.filter(([, method]) => method === 'mobile.term.open')
    expect(opened).toEqual(alive ? [] : [[project, 'mobile.term.open', { cols: 80, rows: 20, agent: launch }, 'desktop']])
    const attached = request.mock.calls.filter(([, method]) => method === 'mobile.term.attach').map(([, , params]) => params?.termId)
    expect(new Set(attached)).toEqual(new Set([alive ? 'previous' : 'resumed']))
  } finally {
    await act(() => root.unmount())
    useApp.setState(initial, true)
    request.mockReset()
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})

it.each([undefined, { kind: 'claude', from: 'source', fork: true }] as const)('新建失败后按原参数重试（%j）', async (launch) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useApp.getState()
  const project = { id: 'project', targetId: 'windows', path: 'C:/work', name: 'Work', lastOpenedAt: 1 }
  const request = vi.mocked(projectRpc).mockImplementation(async (_project, method) => {
    if (method === 'mobile.term.list') {
      // 分支与列表并行，列表失败不影响创建。
      if (launch) throw new Error('读取终端超时')
      return { terminals: [] }
    }
    throw new Error('Windows ConPTY 启动超时')
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(() => {
      useApp.setState({ activeId: 'desktop', eventsConnected: true })
      root.render(<TerminalPanel project={project} launch={launch} />)
    })
    expect(request.mock.calls.map(([, method]) => method)).toEqual([...(launch ? ['mobile.term.open'] : []), 'mobile.term.list'])
    const retry = () => [...host.querySelectorAll('button')].find((button) => button.textContent === '重试')!
    if (launch) expect(host.textContent).not.toContain('读取终端超时')
    else await act(() => host.querySelector<HTMLButtonElement>('[aria-label="新建终端"]')!.click())
    expect(host.textContent).toContain('Windows ConPTY 启动超时')
    await act(() => retry().click())
    const opens = request.mock.calls.filter(([, method]) => method === 'mobile.term.open')
    const params = { cols: 80, rows: 20, ...(launch ? { agent: launch } : {}) }
    expect(opens).toEqual(Array.from({ length: 2 }, () => [project, 'mobile.term.open', params, 'desktop']))
  } finally {
    await act(() => root.unmount())
    useApp.setState(initial, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})

it.each([
  ['terminal_disabled', '请在电脑的手机连接设置中启用手机终端', '请在电脑「设置 → 远程访问」中启用项目终端，然后重试。'],
  ['forbidden', '该方法不在手机网关白名单内', '当前电脑版本不支持手机终端，请更新电脑端。'],
  ['forbidden', '终端不属于当前设备或项目', '终端不属于当前设备或项目'],
  ['method', '未知方法: term.list', '项目主机的服务版本不支持终端。请从电脑重新连接项目主机后重试。'],
])('旧端或权限错误 %s 时保留项目入口并给出对应提示', async (code, message, hint) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useApp.getState()
  const request = vi.mocked(projectRpc).mockRejectedValue(Object.assign(new Error(message), { code }))
  const project = { id: 'project', targetId: 'local', path: '/work', name: 'Work', lastOpenedAt: 1 }
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(() => {
      useApp.setState({ activeId: 'desktop', eventsConnected: true })
      root.render(<TerminalPanel project={project} />)
    })
    expect(host.textContent).toContain(hint)
    expect(host.querySelector<HTMLButtonElement>('[aria-label="新建终端"]')?.disabled).toBe(true)
    expect(request.mock.calls.map(([, method]) => method)).toEqual(['mobile.term.list'])
  } finally {
    await act(() => root.unmount())
    useApp.setState(initial, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})

it('切换和管理列表左滑后点按直接关闭，批量与全部关闭仍需确认', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const restoreDialog = mockDialog()
  const initial = useApp.getState()
  localStorage.clear()
  const project = { id: 'project', targetId: 'local', path: '/work', name: 'Work', lastOpenedAt: 1 }
  const base: TermInfo = {
    termId: 't1', cwd: project.path, shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: false, alive: true, lastSeq: 0,
    cols: 80, rows: 20, startedAt: 1,
  }
  let fail = false
  let tabs = [1, 2, 3, 4, 5].map((index) => ({ ...base, termId: `t${index}`, startedAt: index }))
  const request = vi.mocked(projectRpc).mockImplementation(async (_project, method, params) => {
    if (method === 'mobile.term.list') return { terminals: [...tabs] }
    if (method === 'mobile.term.close') {
      if (fail) throw new Error('网络异常')
      tabs = tabs.filter((item) => item.termId !== params?.termId)
      return {}
    }
    if (method === 'mobile.term.attach') return { ...tabs.find((item) => item.termId === params?.termId)!, mode: 'replay', chunks: [] }
    return {}
  })
  const host = document.body.appendChild(document.createElement('div'))
  const hitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')
  const close = () => host.querySelector<HTMLButtonElement>('.qn-terminal-option-close')
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: close })
  const rows = () => host.querySelectorAll<HTMLButtonElement>('.qn-terminal-option > button:first-child')
  function pointer(row: HTMLButtonElement, type: string, x: number, y: number) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y })
    Object.assign(event, { pointerType: 'touch', pointerId: 1, isPrimary: true })
    row.dispatchEvent(event)
  }
  const swipe = (row: HTMLButtonElement, dx: number, dy = 0) => act(() => {
    pointer(row, 'pointerdown', 160, 50)
    pointer(row, 'pointermove', 160 + dx, 50 + dy)
    pointer(row, 'pointerup', 160 + dx, 50 + dy)
    row.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  })
  const root = createRoot(host)
  const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>('dialog button')].find((item) => item.textContent === text)!
  const closed = () => request.mock.calls.filter(([, method]) => method === 'mobile.term.close').map(([, , params]) => params?.termId)
  const openSwitch = () => act(() => host.querySelector<HTMLButtonElement>('button[aria-label="切换终端"]')!.click())

  try {
    await act(() => {
      useApp.setState({ activeId: 'desktop', eventsConnected: true })
      root.render(<TerminalPanel project={project} />)
    })
    await openSwitch()
    expect(close()).toBeNull()
    await swipe(rows()[1]!, -20, 75)
    expect(close()).toBeNull()
    await swipe(rows()[1]!, -85)
    expect(close()?.getAttribute('aria-label')).toBe('关闭 sh 2')
    await swipe(rows()[1]!, 85)
    expect(close()).toBeNull()
    await swipe(rows()[0]!, -85)
    await swipe(rows()[1]!, -85)
    expect(host.querySelectorAll('.qn-terminal-option-close')).toHaveLength(1)
    expect(rows()[0]?.getAttribute('aria-pressed')).toBe('true')
    expect(closed()).toEqual([])
    const action = close()!
    await swipe(action, 0, 80)
    expect(closed()).toEqual([])
    await act(() => {
      pointer(action, 'pointerdown', 250, 50)
      pointer(action, 'pointerup', 250, 50)
    })
    // WebView 在行已经移除后才补发 click，不能切到补位的下一行。
    await act(() => { rows()[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    expect(closed()).toEqual(['t2'])
    expect(rows()).toHaveLength(4)
    expect(host.textContent).not.toContain('关闭会终止')

    // 管理中左滑不会勾选。失败保留该行，重试只关闭目标终端。
    await act(() => button('管理').click())
    await swipe(rows()[0]!, -90)
    expect(rows()[0]?.getAttribute('aria-checked')).toBe('false')
    fail = true
    await act(() => close()!.click())
    expect(rows()).toHaveLength(4)
    expect(host.querySelector('dialog')?.textContent).toContain('网络异常')
    fail = false
    await act(() => close()!.click())
    expect(closed()).toEqual(['t2', 't1', 't1'])
    expect(rows()).toHaveLength(3)
    expect(host.querySelector('dialog')?.textContent).not.toContain('网络异常')

    const boxes = [...host.querySelectorAll<HTMLButtonElement>('dialog button[role="checkbox"]')]
    await act(() => boxes[0]!.click())
    await act(() => boxes[1]!.click())
    await act(() => button('关闭所选（2）').click())
    expect(host.textContent).toContain('关闭 2 个终端')
    await act(() => button('关闭').click())
    expect(closed().slice(-2)).toEqual(['t3', 't4'])
    expect(host.querySelector('dialog')).toBeNull()

    // 只剩一个时列表不再显示全部关闭；再开一个后可全部关闭。
    tabs.push({ ...base, termId: 't6', startedAt: 6 })
    await openSwitch()
    await act(() => button('全部关闭').click())
    await act(() => button('关闭').click())
    expect(closed().slice(-2).sort()).toEqual(['t5', 't6'])
    expect(host.textContent).toContain('该项目还没有手机终端。')
  } finally {
    await act(() => root.unmount())
    host.remove()
    if (hitTest) Object.defineProperty(document, 'elementFromPoint', hitTest)
    else Reflect.deleteProperty(document, 'elementFromPoint')
    useApp.setState(initial, true)
    request.mockReset()
    localStorage.clear()
    vi.unstubAllGlobals()
    restoreDialog()
  }
})

it.each(['claude', 'codex', 'pi'] as const)('全屏 %s 胶囊保留翻页，只有 Claude 在更多快捷键里显示跳转', async (kind) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  screenMode.fullscreen = true
  const restoreDialog = mockDialog()
  const initial = useApp.getState()
  const project = { id: 'scroll', targetId: 'local', path: '/work', name: 'Work', lastOpenedAt: 1 }
  const terminal: TermInfo = {
    termId: 't1', cwd: project.path, shell: kind, args: [], pid: 1, agent: { kind },
    backend: 'python', supportsResize: false, alive: true, lastSeq: 0, cols: 80, rows: 20, startedAt: 1,
  }
  const writes: string[] = []
  const request = vi.mocked(projectRpc).mockImplementation(async (_project, method, params) => {
    if (method === 'mobile.term.list') return { terminals: [terminal] }
    if (method === 'mobile.term.attach') return { ...terminal, mode: 'replay', chunks: [] }
    if (method === 'mobile.term.write') {
      const data = atob(String(params?.data))
      writes.push(data)
      return { acceptedBytes: data.length }
    }
    return {}
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  const more = () => host.querySelector<HTMLButtonElement>('[aria-label="更多终端快捷键"]')!.click()
  try {
    await act(() => {
      useApp.setState({ activeId: 'desktop', eventsConnected: true })
      root.render(<TerminalPanel project={project} />)
    })
    expect([...host.querySelectorAll('.qn-terminal-program-scroll button')].map((button) => button.getAttribute('aria-label')))
      .toEqual(['向上翻一页', '向下翻一页'])
    await act(more)
    const actions = () => [...host.querySelectorAll<HTMLButtonElement>('dialog .qn-terminal-jump-keys button')]
    expect(actions().map((button) => button.textContent)).toEqual(kind === 'claude' ? ['一键到顶', '一键到底'] : [])
    if (kind === 'claude') {
      await act(() => actions()[0]!.click())
      expect(host.querySelector('dialog')).toBeNull()
      await act(more)
      await act(() => actions()[1]!.click())
      expect(host.querySelector('dialog')).toBeNull()
      expect(writes).toEqual(['\x1b[1;5H', '\x1b[1;5F'])
    } else expect(writes).toEqual([])
  } finally {
    await act(() => root.unmount())
    screenMode.fullscreen = false
    useApp.setState(initial, true)
    request.mockReset()
    localStorage.clear()
    vi.unstubAllGlobals()
    restoreDialog()
  }
})

it('接回新对话时原终端已关闭，不打开其他终端或重新启动 CLI', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useApp.getState()
  const project = { id: 'project', targetId: 'local', path: '/work', name: 'Work', lastOpenedAt: 1 }
  const request = vi.mocked(projectRpc).mockResolvedValue({ terminals: [
    { termId: 'other', alive: true, shell: '/bin/sh', startedAt: 1 },
  ] })
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(() => {
      useApp.setState({ activeId: 'desktop', eventsConnected: true })
      root.render(<TerminalPanel project={project} focus="closed" />)
    })
    expect(host.textContent).toContain('终端已退出')
    expect(request.mock.calls.map(([, method]) => method)).toEqual(['mobile.term.list'])
  } finally {
    await act(() => root.unmount())
    useApp.setState(previous, true)
    request.mockReset()
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})

it('从工作台打开 Claude 聊天后在终端里发首条消息，原地更新标题且不切换项目', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const initial = useApp.getState()
  const workspace = useWorkspace.getState()
  const project = { id: 'terminal', targetId: 'local', path: '/work', name: 'Work', lastOpenedAt: 1 }
  const connection = { id: 'desktop', host: 'localhost', port: 38500, token: '', fp: 'test', name: '电脑', desktopName: '电脑', createdAt: 0 }
  const terminal: TermInfo = {
    termId: 'pty', cwd: project.path, shell: 'claude', args: [], pid: 1, terminalChat: true,
    backend: 'python', supportsResize: false, alive: true, lastSeq: 0, cols: 80, rows: 20, startedAt: 1,
    agent: { kind: 'claude', newChat: true, sessionId: 'session' },
  }
  const request = vi.mocked(projectRpc).mockImplementation(async (_project, method) => {
    if (method === 'mobile.term.list') return { terminals: [terminal] }
    if (method === 'mobile.term.attach') return { ...terminal, mode: 'replay', chunks: [] }
    return { items: [] }
  })
  const thread = { id: 'session', agent: 'claude', title: '最近的代码修改', preview: '', updatedAt: 2,
    targetId: project.targetId, projectId: project.id, cwd: project.path } as const
  const named = { ...thread, title: '整理代码修改' }
  const discoverWorkspaceSessions = vi.fn(async () => [named]).mockResolvedValueOnce([thread])
  const refreshThreads = vi.fn()
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(() => {
      useApp.setState({
        activeId: connection.id, connections: [connection], eventsConnected: true, page: 'workspace',
        selectedProjectId: 'other', selectedTargetId: 'local', discoverWorkspaceSessions, refreshThreads,
        agentSettings: { defaultAgent: 'claude', agents: { local: { claude: { enabled: true, terminalView: 'chat' } } } },
      })
      useWorkspace.setState({ tab: 'sessions', threads: {}, projects: {
        desktop: { items: [project], loading: false, error: false, loaded: true },
      } })
      root.render(<TerminalPanel project={project} focus="pty" />)
    })
    const title = () => host.querySelector('.qn-chat-header .qn-title, .qn-terminal-picker')?.textContent
    expect(title()).toContain('新对话')
    const showModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal')
    const close = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close')
    for (const method of ['showModal', 'close'] as const) Object.defineProperty(HTMLDialogElement.prototype, method, {
      configurable: true, value(this: HTMLDialogElement) { this.open = method === 'showModal' },
    })
    try {
      await act(() => host.querySelector<HTMLButtonElement>('.qn-chat-header button[aria-label="终端操作"]')!.click())
      const actions = host.querySelector('dialog[aria-label="终端操作"]')!
      const raw = [...actions.querySelectorAll('button')].find((item) => item.textContent === '转到终端')!
      await act(() => raw.click())
    } finally {
      if (showModal) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', showModal)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
      if (close) Object.defineProperty(HTMLDialogElement.prototype, 'close', close)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, 'close')
    }
    const activity = (busy: boolean) => deliverTerminalEvent('desktop', {
      targetId: project.targetId, projectId: project.id, name: 'term.activity',
      payload: { termId: 'pty', busy, status: { state: busy ? 'working' : 'done', source: 'hook' } },
    })
    await act(() => activity(true))
    expect(discoverWorkspaceSessions).toHaveBeenCalledWith([project], false, 'claude')
    expect(title()).toContain(thread.title)
    await act(() => activity(false))
    // 首轮结束后改用 CLI 生成的标题。
    expect(title()).toContain(named.title)
    expect(useWorkspace.getState().threads.desktop).toEqual([named])
    expect(discoverWorkspaceSessions).toHaveBeenCalledTimes(2)
    expect(refreshThreads).not.toHaveBeenCalled()
    expect(useApp.getState().selectedProjectId).toBe('other')
  } finally {
    await act(() => root.unmount())
    useApp.setState(initial, true)
    useWorkspace.setState(workspace, true)
    request.mockReset()
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})

it('切换终端列表标出未看过的完成，当前终端在前台显示时记为看过', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const restoreDialog = mockDialog()
  const initial = useApp.getState()
  const terminals = useAgentTerminals.getState()
  localStorage.clear()
  useAgentTerminals.setState({ projects: {}, seen: {} })
  const project = { id: 'project', targetId: 'local', path: '/work', name: 'Work', lastOpenedAt: 1 }
  const base: TermInfo = {
    termId: 'a', cwd: project.path, shell: '/bin/sh', args: [], pid: 1, backend: 'python', supportsResize: false,
    alive: true, lastSeq: 0, cols: 80, rows: 20, startedAt: 1, status: { state: 'done', source: 'program' },
  }
  const tabs = [base, { ...base, termId: 'b', startedAt: 2 }]
  const request = vi.mocked(projectRpc).mockImplementation(async (_project, method, params) => {
    if (method === 'mobile.term.list') return { terminals: tabs }
    if (method === 'mobile.term.attach') return { ...tabs.find((item) => item.termId === params?.termId)!, mode: 'replay', chunks: [] }
    return {}
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const seen = () => Object.values(useAgentTerminals.getState().seen)
  try {
    await act(() => {
      useApp.setState({ activeId: 'desktop', eventsConnected: true })
      root.render(<TerminalPanel project={project} focus="a" background />)
    })
    expect(seen()).toEqual([])
    await act(() => root.render(<TerminalPanel project={project} focus="a" />))
    expect(seen()).toEqual([{ a: true }])
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="切换终端"]')!.click())
    const options = [...document.querySelectorAll('.qn-terminal-option')]
    expect(options.map((item) => !!item.querySelector('svg.lucide-circle-check'))).toEqual([false, true])
    expect(options[1]!.textContent).toContain('已完成')
  } finally {
    await act(() => root.unmount())
    host.remove()
    restoreDialog()
    useApp.setState(initial, true)
    useAgentTerminals.setState(terminals, true)
    request.mockReset()
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})
