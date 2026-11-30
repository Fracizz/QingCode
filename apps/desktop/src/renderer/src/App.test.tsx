// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LOCAL_TARGET, type SshTarget } from '../../shared/backendApi'
import App from './App'
import { useSettingsDialog } from './features/settings'
import { call } from './lib/backend'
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

it('从工作区选择远程主机后，等连接就绪才浏览该主机的项目目录', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const originalTargets = useTargets.getState()
  const originalUi = useUi.getState()
  const remote: SshTarget = { id: 'project-host', name: '远程主机', kind: 'ssh', host: 'dev.example', username: 'dev', port: 22, auth: { kind: 'agent' } }
  const setRemoteState = (state: 'connecting' | 'ready') => useTargets.setState(({ states }) => ({
    states: { ...states, [remote.id]: { id: remote.id, state } },
  }))
  const connect = vi.fn(async () => setRemoteState('connecting'))
  useTargets.setState({ targets: [LOCAL_TARGET, remote], loaded: true, selectedId: LOCAL_TARGET.id,
    states: { local: { id: LOCAL_TARGET.id, state: 'ready' } }, prompts: [], sidebarIds: [], connect,
    load: vi.fn(async () => undefined), select: (id) => useTargets.setState({ selectedId: id }) })
  useUi.setState({ sidebarCollapsed: false, directoryPickerOpen: false, directoryPickerTarget: null })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(<App />))
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="新增项目"]')!.click())
    const picker = document.querySelector('[role="dialog"][aria-label="新增项目"]')!
    const remoteButton = [...picker.querySelectorAll<HTMLButtonElement>('[role="option"] button')]
      .find((button) => button.textContent?.includes(remote.name))!
    await act(() => remoteButton.click())
    expect(connect).toHaveBeenCalledExactlyOnceWith(remote.id)
    expect(document.body.textContent).toContain('正在连接…')
    expect(call).not.toHaveBeenCalledWith('server.req', expect.objectContaining({ method: 'fs.home' }))

    await act(() => setRemoteState('ready'))
    expect(document.body.textContent).toContain('选择项目目录')
    expect(call).toHaveBeenCalledWith('server.req', { targetId: remote.id, method: 'fs.home', params: {} })
  } finally {
    await act(() => root.unmount())
    host.remove()
    useUi.setState(originalUi, true)
    useTargets.setState(originalTargets, true)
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
