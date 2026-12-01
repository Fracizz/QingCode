// @vitest-environment jsdom
import { act, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LOCAL_TARGET, type Project, type SshTarget } from '../../shared/backendApi'
import App from './App'
import { useSettings, useSettingsDialog } from './features/settings'
import { call } from './lib/backend'
import { useCodex } from './store/codex'
import { useProjectTrust } from './store/projectTrust'
import { projectListOf, useProjects } from './store/projects'
import { useTargets } from './store/targets'
import { useUi } from './store/ui'

vi.mock('./lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('./lib/backend')>(),
  call: vi.fn(async (method: string, params?: { method?: string }) => {
    if (method === 'projects.list') return []
    if (method === 'server.req' && params?.method === 'fs.home') return { path: '/projects' }
    if (method === 'server.req' && params?.method === 'fs.list') return { path: '/projects', entries: [] }
    return undefined
  }),
}))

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
  const keys = ['qn-sidebar-workspace-layout', 'qn-sidebar-collapsed-targets', 'qn-sidebar-targets', 'qn-last-target',
    'qn.projects.order.local', `qn.projects.order.${remote.id}`, `qn.projects.tree.${remote.id}`]
  const savedKeys = keys.map((key) => [key, localStorage.getItem(key)] as const)
  localStorage.setItem(keys[0]!, 'grouped')
  localStorage.setItem(keys[1]!, JSON.stringify([remote.id]))
  const scrollIntoView = vi.fn()
  const previousScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView })
  useTargets.setState({ targets: [LOCAL_TARGET, remote], loaded: true, selectedId: LOCAL_TARGET.id,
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
    expect(connect).not.toHaveBeenCalled()

    await act(() => button(modal, '添加').click())
    expect(connect).toHaveBeenCalledExactlyOnceWith(remote.id)
    expect(document.body.textContent).toContain('正在连接…')
    expect(call).not.toHaveBeenCalledWith('server.req', expect.objectContaining({ method: 'fs.home' }))

    await act(() => setRemoteState('ready'))
    expect(call).toHaveBeenCalledWith('server.req', { targetId: remote.id, method: 'fs.home', params: {} })
    await act(() => button(dialog('选择项目目录'), '选择当前目录').click())
    expect(modal.textContent).toContain('/projects')
    expect(name.value).toBe(' 我的项目 ')
    const saves = () => rpc.mock.calls.filter(([method]) => method === 'projects.save')
    expect(saves()).toHaveLength(0)

    await act(() => button(modal, '创建项目').click())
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
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })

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

it('侧栏远程连接提示待更新，设置连接可确认更新对应主机', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const originalTargets = useTargets.getState()
  const originalUi = useUi.getState()
  const originalSettingsDialog = useSettingsDialog.getState()
  const remote: SshTarget = { id: 'saved-connection', name: '远程主机', kind: 'ssh', host: 'dev.example', username: 'dev', port: 22, auth: { kind: 'agent' } }
  const forceUpdate = vi.fn(async () => undefined)
  useTargets.setState({ targets: [LOCAL_TARGET, remote], loaded: true, selectedId: LOCAL_TARGET.id,
    states: { local: { id: LOCAL_TARGET.id, state: 'ready', serverUpToDate: true } },
    load: vi.fn(async () => undefined), forceUpdate })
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
    expect(host.querySelector('[aria-label="远程连接"]')).toBeTruthy()
    await act(() => setRemoteVersion(false))
    const connections = host.querySelector<HTMLButtonElement>('[aria-label="远程连接 · Server 待更新"]')!
    expect(connections.querySelector('.bg-qn-warn')).toBeTruthy()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await act(() => connections.click())
    await act(() => vi.dynamicImportSettled())
    const settings = host.querySelector('main[aria-labelledby="settings-title"]')!
    expect(settings.querySelector('nav [aria-current="page"]')?.textContent).toBe('连接')
    const [localRow, remoteRow] = [...settings.querySelectorAll('section ul li')]
    expect(findButton(localRow!, '强制更新 Server')?.disabled).toBe(true)
    expect(remoteRow?.textContent).toContain(remote.name)
    expect(remoteRow?.textContent).toContain('Server 待更新')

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
    expect(remoteRow?.textContent).not.toContain('Server 待更新')
    expect(update.disabled).toBe(true)
    await act(() => useUi.setState({ sidebarCollapsed: false }))
    expect(host.querySelector('[aria-label="远程连接 · Server 待更新"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettingsDialog.setState(originalSettingsDialog, true)
    useUi.setState(originalUi, true)
    useTargets.setState(originalTargets, true)
    vi.unstubAllGlobals()
  }
})

it.each([
  { label: '默认设置', general: {}, restoresRemote: false },
  { label: '升级前保存的设置', general: { autoConnectLast: true }, restoresRemote: false },
  { label: '明确开启恢复上次目标', general: { restoreLastTargetOnStartup: true }, restoresRemote: true },
])('$label，启动时连接本机', async ({ general, restoresRemote }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalTargets = useTargets.getState()
  const originalSettings = useSettings.getState()
  const originalProjects = useProjects.getState()
  const originalCodex = useCodex.getState()
  const remote: SshTarget = { id: 'last-remote', name: '远程主机', kind: 'ssh', host: 'dev.example', username: 'dev', port: 22, auth: { kind: 'agent' } }
  const savedKeys = ['qn-last-target', 'qn-sidebar-targets'].map((key) => [key, localStorage.getItem(key)] as const)
  localStorage.setItem('qn-last-target', remote.id)
  const rpc = vi.mocked(call)
  const fallback = rpc.getMockImplementation()!
  rpc.mockClear().mockImplementation(async (method, params) => {
    if (method === 'targets.list') return [LOCAL_TARGET, remote].map((target) => ({ ...target, connectionState: 'idle' }))
    if (method === 'settings.get') return { general }
    return fallback(method, params)
  })
  useTargets.setState(useTargets.getInitialState(), true)
  useSettings.setState(useSettings.getInitialState(), true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(<StrictMode><App /></StrictMode>))
    const connections = rpc.mock.calls.filter(([method]) => method === 'target.connect')
    expect(connections).toContainEqual(['target.connect', { id: LOCAL_TARGET.id }])
    expect(connections).toHaveLength(restoresRemote ? 2 : 1)
    if (restoresRemote) expect(connections).toContainEqual(['target.connect', { id: remote.id, startup: true }])
    expect(useTargets.getState().selectedId).toBe(restoresRemote ? remote.id : LOCAL_TARGET.id)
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
