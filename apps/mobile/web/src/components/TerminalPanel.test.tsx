// @vitest-environment jsdom
import type { TermInfo } from '@qn/protocol'
import { act, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { projectRpc } from '../projectApi'
import { useApp } from '../store'
import { TerminalPanel } from './TerminalPanel'

vi.mock('../projectApi', () => ({ projectRpc: vi.fn() }))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 20
    options = { disableStdin: true }
    unicode = { activeVersion: '' }
    modes = { applicationCursorKeysMode: true, mouseTrackingMode: 'none' }
    buffer = { active: { type: 'normal', baseY: 0, viewportY: 0 } }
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

it('打开时接回终端，可显式新建和切换，重开时接回上次选中的终端', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const dialog = HTMLDialogElement.prototype
  const dialogMethods = ['showModal', 'close'] as const
  const descriptors = dialogMethods.map((method) => Object.getOwnPropertyDescriptor(dialog, method))
  for (const method of dialogMethods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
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
      root.render(<StrictMode><TerminalPanel project={project} onClose={() => {}} /></StrictMode>)
    })
    expect(pickerName()).toBe('sh 1')
    expect(request).toHaveBeenCalledWith(project, 'mobile.term.attach', { termId: 'old', sinceSeq: 0 }, 'desktop')
    expect(request.mock.calls.filter(([, method]) => method === 'mobile.term.open')).toHaveLength(0)

    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="新建终端"]')!.click())
    expect(pickerName()).toBe('sh 2')
    expect(request).toHaveBeenCalledWith(project, 'mobile.term.attach', { termId: 'new', sinceSeq: 0 }, 'desktop')

    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="发送 上方向键"]')!.click())
    expect(request).toHaveBeenCalledWith(project, 'mobile.term.write', { termId: 'new', data: btoa('\x1bOA') }, 'desktop')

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
    await act(() => root.render(<StrictMode><TerminalPanel project={project} onClose={() => {}} /></StrictMode>))
    expect(request.mock.calls.filter(([, method]) => method === 'mobile.term.open')).toHaveLength(1)
    expect(pickerName()).toBe('sh 2')
  } finally {
    await act(() => root.unmount())
    useApp.setState(initial, true)
    request.mockReset()
    localStorage.clear()
    vi.unstubAllGlobals()
    dialogMethods.forEach((method, index) => {
      const descriptor = descriptors[index]
      if (descriptor) Object.defineProperty(dialog, method, descriptor)
      else Reflect.deleteProperty(dialog, method)
    })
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
      root.render(<StrictMode><TerminalPanel project={project} launch={launch} onClose={() => {}} /></StrictMode>)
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

it('手机终端把派发说明填入草稿，由用户确认发送', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const dialog = HTMLDialogElement.prototype
  const dialogMethods = ['showModal', 'close'] as const
  const descriptors = dialogMethods.map((method) => Object.getOwnPropertyDescriptor(dialog, method))
  for (const method of dialogMethods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  const initial = useApp.getState()
  const project = { id: 'project', targetId: 'local', path: '/work', name: 'Work', lastOpenedAt: 1 }
  const terminal: TermInfo = {
    termId: 'agent', cwd: project.path, shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: true, alive: true, lastSeq: 0, cols: 80, rows: 20, startedAt: 1,
    agent: { kind: 'claude' }, delegationReady: true,
  }
  const guide = 'Use the terminal delegation helper.'
  const request = vi.mocked(projectRpc).mockImplementation(async (_project, method) => {
    if (method === 'mobile.term.list') return { terminals: [terminal] }
    if (method === 'mobile.term.attach') return { ...terminal, mode: 'replay', chunks: [] }
    if (method === 'mobile.term.delegationGuide') return guide
    return {}
  })
  const host = document.createElement('div')
  const root = createRoot(host)

  try {
    await act(() => {
      useApp.setState({ activeId: 'desktop', eventsConnected: true })
      root.render(<TerminalPanel project={project} onClose={() => {}} />)
    })
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="终端操作"]')!.click())
    const button = [...host.querySelectorAll<HTMLButtonElement>('dialog button')].find((item) => item.textContent === '把派发说明加入草稿')!
    await act(() => button.click())
    expect(request).toHaveBeenCalledWith(project, 'mobile.term.delegationGuide', { termId: 'agent' }, 'desktop')
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="终端草稿"]')?.value).toBe(guide)
    expect(request.mock.calls.some(([, method]) => method === 'mobile.term.write')).toBe(false)
  } finally {
    await act(() => root.unmount())
    useApp.setState(initial, true)
    request.mockReset()
    vi.unstubAllGlobals()
    dialogMethods.forEach((method, index) => {
      const descriptor = descriptors[index]
      if (descriptor) Object.defineProperty(dialog, method, descriptor)
      else Reflect.deleteProperty(dialog, method)
    })
  }
})

it.each([undefined, { kind: 'claude', from: 'source', fork: true }] as const)('新建失败后按原参数重试（%j）', async (launch) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useApp.getState()
  const project = { id: 'project', targetId: 'windows', path: 'C:/work', name: 'Work', lastOpenedAt: 1 }
  let failList = Boolean(launch)
  const request = vi.mocked(projectRpc).mockImplementation(async (_project, method) => {
    if (method === 'mobile.term.list') {
      if (failList) throw new Error('读取终端超时')
      return { terminals: [] }
    }
    throw new Error('Windows ConPTY 启动超时')
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(() => {
      useApp.setState({ activeId: 'desktop', eventsConnected: true })
      root.render(<TerminalPanel project={project} launch={launch} onClose={() => {}} />)
    })
    expect(request.mock.calls.map(([, method]) => method)).toEqual(['mobile.term.list'])
    const retry = () => [...host.querySelectorAll('button')].find((button) => button.textContent === '重试')!
    if (launch) {
      expect(host.textContent).toContain('读取终端超时')
      failList = false
      await act(() => retry().click())
    } else await act(() => host.querySelector<HTMLButtonElement>('[aria-label="新建终端"]')!.click())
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
  ['terminal_disabled', '请在电脑的手机连接设置中启用手机终端', '请在电脑「设置 → 手机连接」中启用项目终端，然后重试。'],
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
      root.render(<TerminalPanel project={project} onClose={() => {}} />)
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

it('切换列表可单个关闭（先确认）并批量勾选或全部关闭', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const dialog = HTMLDialogElement.prototype
  const dialogMethods = ['showModal', 'close'] as const
  const descriptors = dialogMethods.map((method) => Object.getOwnPropertyDescriptor(dialog, method))
  for (const method of dialogMethods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  const initial = useApp.getState()
  localStorage.clear()
  const project = { id: 'project', targetId: 'local', path: '/work', name: 'Work', lastOpenedAt: 1 }
  const base: TermInfo = {
    termId: 't1', cwd: project.path, shell: '/bin/sh', args: [], pid: 1,
    backend: 'python', supportsResize: false, alive: true, lastSeq: 0,
    cols: 80, rows: 20, startedAt: 1,
  }
  let tabs = [1, 2, 3, 4].map((index) => ({ ...base, termId: `t${index}`, startedAt: index }))
  const request = vi.mocked(projectRpc).mockImplementation(async (_project, method, params) => {
    if (method === 'mobile.term.list') return { terminals: [...tabs] }
    if (method === 'mobile.term.close') {
      tabs = tabs.filter((item) => item.termId !== params?.termId)
      return {}
    }
    if (method === 'mobile.term.attach') return { ...tabs.find((item) => item.termId === params?.termId)!, mode: 'replay', chunks: [] }
    return {}
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>('dialog button')].find((item) => item.textContent === text)!
  const closed = () => request.mock.calls.filter(([, method]) => method === 'mobile.term.close').map(([, , params]) => params?.termId)
  const openSwitch = () => act(() => host.querySelector<HTMLButtonElement>('button[aria-label="切换终端"]')!.click())

  try {
    await act(() => {
      useApp.setState({ activeId: 'desktop', eventsConnected: true })
      root.render(<TerminalPanel project={project} onClose={() => {}} />)
    })
    await openSwitch()
    // 行内关闭先弹确认，取消后回到列表且不发请求。
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="关闭 sh 2"]')!.click())
    expect(host.textContent).toContain('关闭会终止「sh 2」。')
    await act(() => button('取消').click())
    expect(closed()).toEqual([])
    expect(host.querySelectorAll('dialog button[aria-pressed]')).toHaveLength(4)
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="关闭 sh 2"]')!.click())
    await act(() => button('关闭').click())
    expect(closed()).toEqual(['t2'])
    expect(host.querySelectorAll('dialog button[aria-pressed]')).toHaveLength(3)

    // 管理模式勾选两项后批量关闭。
    await act(() => button('管理').click())
    const boxes = [...host.querySelectorAll<HTMLButtonElement>('dialog button[role="checkbox"]')]
    await act(() => boxes[0]!.click())
    await act(() => boxes[1]!.click())
    await act(() => button('关闭所选（2）').click())
    expect(host.textContent).toContain('关闭 2 个终端')
    await act(() => button('关闭').click())
    expect(closed()).toEqual(['t2', 't1', 't3'])
    expect(host.querySelector('dialog')).toBeNull()

    // 只剩一个时列表不再显示全部关闭；再开一个后可全部关闭。
    tabs.push({ ...base, termId: 't5', startedAt: 5 })
    await openSwitch()
    await act(() => button('全部关闭').click())
    await act(() => button('关闭').click())
    expect(closed().slice(3).sort()).toEqual(['t4', 't5'])
    expect(host.textContent).toContain('该项目还没有手机终端。')
  } finally {
    await act(() => root.unmount())
    useApp.setState(initial, true)
    request.mockReset()
    localStorage.clear()
    vi.unstubAllGlobals()
    dialogMethods.forEach((method, index) => {
      const descriptor = descriptors[index]
      if (descriptor) Object.defineProperty(dialog, method, descriptor)
      else Reflect.deleteProperty(dialog, method)
    })
  }
})
