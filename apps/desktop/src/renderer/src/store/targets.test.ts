import { afterEach, expect, it, vi } from 'vitest'
import { LOCAL_TARGET, type SshTarget, type TargetStateEvent } from '../../../shared/backendApi'
import { hasUnseenSshFailure, restoreTargetConnection, sidebarTargets, useTargets } from './targets'

const backend = vi.hoisted(() => ({ call: vi.fn(), on: vi.fn(), onBackendRestart: vi.fn() }))
vi.mock('../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/backend')>(),
  ...backend,
}))

afterEach(() => {
  vi.unstubAllGlobals()
  useTargets.setState(useTargets.getInitialState())
})

it('加载目标时保留上次远程选择，启动连接的状态由后端更新', async () => {
  const remote: SshTarget = { id: 'remote', name: '远程', kind: 'ssh', host: 'host', port: 22, username: 'user', auth: { kind: 'password' }, hasSavedSecret: true }
  const stored = new Map([['qn-last-target', remote.id]])
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  })
  backend.call.mockResolvedValueOnce([{ ...LOCAL_TARGET, connectionState: 'ready' }, remote]).mockResolvedValueOnce(undefined)
  await useTargets.getState().load()
  expect(useTargets.getState().selectedId).toBe('local')
  expect(stored.get('qn-last-target')).toBe(remote.id)

  useTargets.getState().connectOnStartup(true)
  expect(useTargets.getState().selectedId).toBe(remote.id)
  expect(backend.call).toHaveBeenLastCalledWith('target.connect', { id: remote.id, startup: true })
  await Promise.resolve()
  expect(useTargets.getState().states[remote.id]?.state).toBe('connecting')
  const onState = backend.on.mock.calls.find(([name]) => name === 'target.state')?.[1] as (event: TargetStateEvent) => void

  useTargets.getState().select('local')
  onState({ id: remote.id, state: 'error', detail: '启动时连接超时' })
  expect(useTargets.getState().states[remote.id]?.state).toBe('error')
  expect(useTargets.getState().connectErrors[remote.id]).toBe('启动时连接超时')
  expect(useTargets.getState().selectedId).toBe('local')
  expect(stored.get('qn-last-target')).toBe('local')

  useTargets.getState().dismissSidebarError(remote.id)
  onState({ id: remote.id, state: 'error', detail: '启动时连接超时' })
  expect(useTargets.getState().dismissedSidebarErrors[remote.id]).toBe(true)
  onState({ id: remote.id, state: 'connecting' })
  onState({ id: remote.id, state: 'error', detail: '启动时连接超时' })
  expect(useTargets.getState().dismissedSidebarErrors[remote.id]).toBeUndefined()

  onState({ id: remote.id, state: 'ready' })
  expect(useTargets.getState().connectErrors[remote.id]).toBeUndefined()
})

it('先恢复上次目标和侧栏主机，后台有空位时再连接其他主机', async () => {
  const remote: SshTarget = { id: 'last', name: '远程', kind: 'ssh', host: 'host', port: 22, username: 'user', auth: { kind: 'agent' } }
  const ids = ['other-1', 'other-2', 'other-3', 'side', 'manual', 'disabled']
  const targets = [LOCAL_TARGET, ...ids.map((id) => ({ ...remote, id })), remote]
  vi.stubGlobal('localStorage', { getItem: () => remote.id, setItem() {} })
  const pending = new Map<string, () => void>()
  const connect = vi.fn((id: string) => new Promise<void>((resolve) => { pending.set(id, resolve) }))
  useTargets.setState({ targets, sidebarIds: ['side'], connect })
  useTargets.getState().connectOnStartup(true)
  const started = () => connect.mock.calls.map(([id]) => id)
  try {
    expect(started()).toEqual(['last', 'local', 'side', 'other-1', 'other-2'])
    useTargets.setState(({ targets }) => ({ targets: targets.map((target) =>
      target.kind === 'ssh' && target.id === 'disabled' ? { ...target, autoConnectOnStartup: false } : target) }))
    backend.call.mockResolvedValueOnce(undefined)
    await useTargets.getState().disconnect('manual')

    pending.get('other-1')?.()
    await vi.waitFor(() => expect(started()).toEqual(['last', 'local', 'side', 'other-1', 'other-2', 'other-3']))
    pending.get('other-2')?.()
    await Promise.resolve()
    expect(started()).toHaveLength(6)
  } finally {
    for (const resolve of pending.values()) resolve()
  }
})

it('上次对话在会自动连接的 SSH 主机上时直接切过去，关闭自动连接的主机仍打开本机', () => {
  const remote: SshTarget = { id: 'remote', name: '远程', kind: 'ssh', host: 'host', port: 22, username: 'user', auth: { kind: 'agent' } }
  const connect = vi.fn(async () => {})
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {} })
  useTargets.setState({ targets: [LOCAL_TARGET, { ...remote, autoConnectOnStartup: false }], selectedId: 'local', sidebarIds: [], states: {}, connect })
  useTargets.getState().connectOnStartup(false, remote.id)
  expect(useTargets.getState().selectedId).toBe('local')
  expect(connect).toHaveBeenCalledExactlyOnceWith('local')

  useTargets.setState({ targets: [LOCAL_TARGET, remote] })
  useTargets.getState().connectOnStartup(false, remote.id)
  expect(useTargets.getState().selectedId).toBe(remote.id)
  expect(connect).toHaveBeenCalledWith(remote.id, undefined, true)
})

it('重启按实际对话优先于旧的目标选择，直连目标遵循恢复开关', () => {
  const direct = { kind: 'direct' as const, id: 'direct', name: '直连', host: 'dev', port: 47390, fingerprint: 'a'.repeat(64) }
  const old = { ...direct, id: 'old' }
  vi.stubGlobal('localStorage', { getItem: () => old.id, setItem() {} })
  const connect = vi.fn(async () => {})
  useTargets.setState({ targets: [LOCAL_TARGET, old, direct], connect })
  const startup = useTargets.getState().connectOnStartup
  startup(true, LOCAL_TARGET.id)
  expect(useTargets.getState().selectedId).toBe(LOCAL_TARGET.id)
  startup(false, direct.id)
  expect(useTargets.getState().selectedId).toBe(LOCAL_TARGET.id)
  expect(connect.mock.calls).toEqual([['local'], ['local']])
  expect(startup(true, direct.id)).toBe(true)
  expect(useTargets.getState().selectedId).toBe(direct.id)
  expect(connect).toHaveBeenCalledWith(direct.id, undefined, true)
})

it('已禁用的主机跳过上次目标恢复、后台连接和手动连接', async () => {
  const target: SshTarget = { id: 'disabled', name: '远程', kind: 'ssh', host: 'host', port: 22,
    username: 'user', auth: { kind: 'agent' }, enabled: false, autoConnectOnStartup: true }
  vi.stubGlobal('localStorage', { getItem: () => target.id })
  backend.call.mockClear()
  useTargets.setState({ targets: [LOCAL_TARGET, target], sidebarIds: [target.id], states: { local: { id: 'local', state: 'ready' } } })
  useTargets.getState().connectOnStartup(true)
  await expect(restoreTargetConnection(target.id, true)).resolves.toBe(false)
  await useTargets.getState().connect(target.id)
  expect(useTargets.getState().selectedId).toBe('local')
  expect(backend.call).not.toHaveBeenCalled()
})

it('本机禁用时只按原偏好连接 SSH，不恢复本机对话或给手动主机拨号', async () => {
  const remote: SshTarget = { id: 'ssh', kind: 'ssh', host: 'host', name: '开发机', username: 'user', port: 22, auth: { kind: 'agent' } }
  const manual = { ...remote, id: 'manual', autoConnectOnStartup: false }
  backend.call.mockReset().mockResolvedValueOnce([{ ...LOCAL_TARGET, enabled: false }, manual, remote])
  const connect = vi.fn(async () => undefined)
  useTargets.setState({ connect })
  await useTargets.getState().load()
  expect(useTargets.getState().connectOnStartup(true, 'local')).toBe(false)
  expect(useTargets.getState().selectedId).toBe(remote.id)
  expect(connect).toHaveBeenCalledExactlyOnceWith(remote.id, undefined, true)
  await expect(restoreTargetConnection('local', true)).resolves.toBe(false)
  useTargets.getState().hideFromSidebar(remote.id)
  expect(useTargets.getState().selectedId).toBe(manual.id)
  useTargets.setState({ targets: [{ ...LOCAL_TARGET, enabled: false }, manual] })
  expect(useTargets.getState().connectOnStartup(false, manual.id)).toBe(false)
  expect(connect).toHaveBeenCalledOnce()
})

it('仅有本机时仍能停用和重新启用，不再自动连接禁用的本机', async () => {
  const connect = vi.fn(async () => undefined)
  backend.call.mockReset()
  useTargets.setState({ targets: [LOCAL_TARGET], states: { local: { id: 'local', state: 'ready' } }, connect })
  await useTargets.getState().setEnabled('local', false)
  const disabled = useTargets.getState()
  expect(disabled.states.local?.state).toBe('idle')
  expect(sidebarTargets(disabled.targets, [], disabled.selectedId)).toEqual([])
  disabled.connectOnStartup(false)
  expect(connect).not.toHaveBeenCalled()
  await disabled.setEnabled('local', true)
  expect(connect).toHaveBeenCalledExactlyOnceWith('local')
  expect(sidebarTargets(useTargets.getState().targets, [], 'local')).toHaveLength(1)
})

it('SSH 连接失败的侧栏红点：查看后或关闭自动连接即熄灭，再次失败重新提醒', () => {
  const remote: SshTarget = { id: 'remote', name: '远程', kind: 'ssh', host: 'host', port: 22, username: 'user', auth: { kind: 'password' }, hasSavedSecret: true }
  useTargets.setState({ targets: [remote], states: { remote: { id: 'remote', state: 'error', detail: '失败' } } })
  expect(hasUnseenSshFailure(useTargets.getState())).toBe(true)

  useTargets.getState().markErrorsSeen()
  expect(hasUnseenSshFailure(useTargets.getState())).toBe(false)

  useTargets.setState({ states: { remote: { id: 'remote', state: 'connecting' } }, seenErrors: {} })
  useTargets.setState({ states: { remote: { id: 'remote', state: 'error', detail: '失败' } } })
  expect(hasUnseenSshFailure(useTargets.getState())).toBe(true)

  useTargets.setState({ targets: [{ ...remote, autoConnectOnStartup: false }] })
  expect(hasUnseenSshFailure(useTargets.getState())).toBe(false)
})

it('选中的目标加入侧栏，从侧栏移除活动目标时回到本机', () => {
  const stored = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  })
  useTargets.getState().select('remote')
  useTargets.getState().select('other')
  expect(useTargets.getState().sidebarIds).toEqual(['remote', 'other'])
  useTargets.getState().hideFromSidebar('other')
  expect(useTargets.getState().sidebarIds).toEqual(['remote'])
  expect(useTargets.getState().selectedId).toBe('local')
  expect(JSON.parse(stored.get('qn-sidebar-targets') ?? '[]')).toEqual(['remote'])
})

it('只在强制更新回包后展示版本，并区分已是当前版本和失败', async () => {
  const version = '0.0.5-beta.6+abcdef012345'
  const releaseVersion = 'v0.0.5-beta.6'
  let finish!: (result: { version: string; updated: boolean }) => void
  backend.call.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
  const pending = useTargets.getState().forceUpdate('local')
  expect(useTargets.getState().notice).toBeNull()
  finish({ version, updated: true })
  await pending
  expect(useTargets.getState().notice).toBe(`Server 已更新至 ${releaseVersion}`)

  backend.call.mockResolvedValueOnce({ version, updated: false })
  await useTargets.getState().forceUpdate('local')
  expect(useTargets.getState().notice).toBe(`Server 已是当前版本 ${releaseVersion}`)

  backend.call.mockRejectedValueOnce(new Error('无法确认更新后的 Server 版本'))
  await useTargets.getState().forceUpdate('local')
  expect(useTargets.getState().notice).toBe('无法确认更新后的 Server 版本')
})

it('侧栏隐藏已禁用的目标，当前选中的也不例外，重新启用后恢复', () => {
  const remote = (id: string, enabled?: boolean): SshTarget => ({ id, kind: 'ssh', name: id, host: id, port: 22,
    username: 'user', auth: { kind: 'agent' }, enabled })
  const ids = (enabled: boolean) => sidebarTargets(
    [LOCAL_TARGET, remote('side', enabled), remote('current', enabled), remote('kept')], ['side', 'kept'], 'current').map(({ id }) => id)
  expect(ids(false)).toEqual(['local', 'kept'])
  expect(ids(true)).toEqual(['local', 'side', 'current', 'kept'])
})
