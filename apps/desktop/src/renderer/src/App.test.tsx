// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LOCAL_TARGET, type SshTarget } from '../../shared/backendApi'
import App from './App'
import { useSettingsDialog } from './features/settings'
import { call } from './lib/backend'
import { useProjects } from './store/projects'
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

it('创建项目模态框可搜索主机，等待连接后选目录，再确认名称和信任', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const originalTargets = useTargets.getState()
  const originalUi = useUi.getState()
  const originalProjects = useProjects.getState()
  const remote: SshTarget = { id: 'project-host', name: '远程主机', kind: 'ssh', host: 'dev.example', username: 'dev', port: 22, auth: { kind: 'agent' } }
  const setRemoteState = (state: 'connecting' | 'ready') => useTargets.setState(({ states }) => ({
    states: { ...states, [remote.id]: { id: remote.id, state } },
  }))
  const connect = vi.fn(async () => setRemoteState('connecting'))
  const add = vi.fn(async () => ({
    id: 'new-project', targetId: remote.id, path: '/projects', name: '我的项目', lastOpenedAt: 0, trusted: false,
  }))
  useProjects.setState({ add })
  useTargets.setState({ targets: [LOCAL_TARGET, remote], loaded: true, selectedId: LOCAL_TARGET.id,
    states: { local: { id: LOCAL_TARGET.id, state: 'ready' } }, prompts: [], sidebarIds: [], connect,
    load: vi.fn(async () => undefined), select: (id) => useTargets.setState({ selectedId: id }) })
  useUi.setState({ sidebarCollapsed: false, directoryPickerOpen: false, directoryPickerTarget: null })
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
    expect(add).not.toHaveBeenCalled()

    await act(() => button(modal, '创建项目').click())
    expect(dialog('信任此项目？')).toBeTruthy()
    await act(() => dialog('信任此项目？').querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click())
    expect(name.value).toBe(' 我的项目 ')
    expect(add).not.toHaveBeenCalled()
    await act(() => button(modal, '创建项目').click())
    await act(() => button(dialog('信任此项目？'), '暂不信任').click())
    expect(add).toHaveBeenCalledExactlyOnceWith(remote.id, '/projects', false, '我的项目')
    expect(modal.isConnected).toBe(false)
    expect(useTargets.getState().selectedId).toBe(remote.id)

    await act(() => trigger.click())
    expect(dialog('创建项目').querySelector<HTMLInputElement>('[aria-label="项目名称"]')!.value).toBe('')
    await act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(dialog('创建项目')).toBeUndefined()
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger))
  } finally {
    await act(() => root.unmount())
    host.remove()
    useUi.setState(originalUi, true)
    useTargets.setState(originalTargets, true)
    useProjects.setState(originalProjects, true)
    vi.unstubAllGlobals()
  }
})

it('侧栏底部的远程连接图标直达设置的连接管理', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const originalTargets = useTargets.getState()
  const originalUi = useUi.getState()
  const originalSettingsDialog = useSettingsDialog.getState()
  const remote: SshTarget = { id: 'saved-connection', name: '远程主机', kind: 'ssh', host: 'dev.example', username: 'dev', port: 22, auth: { kind: 'agent' } }
  useTargets.setState({ targets: [LOCAL_TARGET, remote], loaded: true, selectedId: LOCAL_TARGET.id,
    states: { local: { id: LOCAL_TARGET.id, state: 'ready' } }, load: vi.fn(async () => undefined) })
  useUi.setState({ sidebarCollapsed: false })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(<App />))
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="远程连接"]')!.click())
    const settings = host.querySelector('main[aria-labelledby="settings-title"]')!
    expect(settings.querySelector('nav [aria-current="page"]')?.textContent).toBe('连接')
    expect(settings.querySelector('section ul')?.textContent).toContain(remote.name)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useSettingsDialog.setState(originalSettingsDialog, true)
    useUi.setState(originalUi, true)
    useTargets.setState(originalTargets, true)
    vi.unstubAllGlobals()
  }
})
