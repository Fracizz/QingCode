import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentUpdatesResult } from '@qn/protocol'
import type { Target } from '../../../../shared/backendApi'
import { defaultAppSettings } from '../settings/settingsModel'
import { BackendCallError, call } from '../../lib/backend'
import { agentUpdatesParams, cliUpdateRows, installedPathToSave, needsNpmInstall, runKey, startableRows, useAgentCliUpdates } from './agentCliUpdates'

vi.mock('../../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/backend')>(),
  call: vi.fn(),
}))

const request = vi.mocked(call)
const ssh = { id: 'ssh1', kind: 'ssh', name: 'box' } as unknown as Target
const direct = { id: 'd1', kind: 'direct', name: 'direct' } as unknown as Target

const result = (overrides: Partial<AgentUpdatesResult['agents'][number]> = {}): AgentUpdatesResult => ({
  checkedAt: 0,
  agents: [
    { agent: 'claude', installed: '2.1.0', latest: '2.2.0', updateAvailable: true, method: 'native', command: 'claude update', runnable: true, ...overrides },
    { agent: 'codex', installed: '0.172.0', latest: '0.172.0', updateAvailable: false, method: 'npm' },
  ],
})

beforeEach(() => {
  request.mockReset()
  useAgentCliUpdates.setState({ byTarget: {}, runs: {} })
})

afterEach(() => vi.useRealTimers())

describe('agentUpdatesParams', () => {
  it('带上安装源和设置里的程序路径；直连目标不带路径', () => {
    const settings = defaultAppSettings()
    settings.general = { ...settings.general, agentInstallSource: 'china' }
    settings.agents = { ssh1: { claude: { enabled: true, path: ' /opt/claude ' } }, d1: { claude: { enabled: true, path: '/x' } } }
    expect(agentUpdatesParams(ssh, settings)).toEqual({ source: 'china', claudePath: '/opt/claude' })
    expect(agentUpdatesParams(direct, settings)).toEqual({ source: 'china' })
  })
})

describe('cliUpdateRows', () => {
  it('只列出有新版本或有升级记录的已启用 Agent', () => {
    const byTarget = { ssh1: { key: '{}', fetchedAt: 0, result: result() } }
    expect(cliUpdateRows(['ssh1'], byTarget, {}, () => true).map((row) => row.agent)).toEqual(['claude'])
    expect(cliUpdateRows(['ssh1'], byTarget, {}, (_, agent) => agent !== 'claude')).toEqual([])
    const runs = { [runKey('ssh1', 'codex')]: { state: 'running' as const, command: 'npm i' } }
    expect(cliUpdateRows(['ssh1'], byTarget, runs, () => true).map((row) => row.agent)).toEqual(['claude', 'codex'])
    // 未连接的目标不列出。
    expect(cliUpdateRows([], byTarget, runs, () => true)).toEqual([])
  })
})

describe('unknown install method', () => {
  it('offers the npm install only when there is no update command', () => {
    const [claude] = result().agents
    const unknown = { agent: 'codex' as const, installed: '0.177.4', latest: '0.180.0', updateAvailable: true, method: 'unknown' as const }
    expect(needsNpmInstall(unknown)).toBe(true)
    expect(needsNpmInstall({ ...unknown, updateAvailable: false })).toBe(false)
    expect(needsNpmInstall({ ...unknown, method: 'brew', command: 'brew upgrade --cask codex' })).toBe(false)
    expect(needsNpmInstall(claude!)).toBe(false)
  })

  it('saves the new path when the old copy would still be used', () => {
    expect(installedPathToSave({ path: '/npm/codex', autoResolved: false }, undefined)).toBe('/npm/codex')
    expect(installedPathToSave({ path: '/npm/codex', autoResolved: true }, '/opt/codex')).toBe('/npm/codex')
    expect(installedPathToSave({ path: '/npm/codex', autoResolved: true }, ' ')).toBeUndefined()
  })
})

describe('useAgentCliUpdates', () => {
  it('间隔内相同参数不重复检测，并发检测共用一次请求', async () => {
    request.mockResolvedValue(result())
    const { check } = useAgentCliUpdates.getState()
    await Promise.all([check('ssh1', {}), check('ssh1', {})])
    await check('ssh1', {})
    expect(request).toHaveBeenCalledTimes(1)
    await check('ssh1', { source: 'china' })
    expect(request).toHaveBeenCalledTimes(2)
    await check('ssh1', { source: 'china' }, 0)
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('升级成功后清除记录并重新检测', async () => {
    request.mockImplementation(async (_method, params) => {
      const { method } = params as { method: string }
      if (method === 'agent.update') return { ok: true, command: 'claude update', before: '2.1.0', after: '2.2.0', latest: '2.2.0' }
      return result({ installed: '2.2.0', updateAvailable: false })
    })
    await useAgentCliUpdates.getState().run('ssh1', 'claude', {}, 'claude update')
    expect(request).toHaveBeenCalledWith('server.req', { targetId: 'ssh1', method: 'agent.update', params: { agent: 'claude' } })
    const state = useAgentCliUpdates.getState()
    expect(state.runs).toEqual({})
    expect(state.byTarget.ssh1?.result?.agents[0]?.installed).toBe('2.2.0')
  })

  it('版本未达到最新或请求出错时记为失败', async () => {
    request.mockImplementation(async (_method, params) => {
      const { method } = params as { method: string }
      if (method === 'agent.update') return { ok: false, command: 'claude update', after: '2.1.0', latest: '2.2.0', output: 'boom' }
      return result()
    })
    await useAgentCliUpdates.getState().run('ssh1', 'claude', {}, 'claude update')
    expect(useAgentCliUpdates.getState().runs[runKey('ssh1', 'claude')]).toEqual({
      state: 'failed', command: 'claude update', message: '升级后仍为 2.1.0，最新为 2.2.0', output: 'boom',
    })

    request.mockImplementation(async (_method, params) => {
      if ((params as { method: string }).method === 'agent.update') throw new BackendCallError('method', 'unknown method')
      return result()
    })
    await useAgentCliUpdates.getState().run('ssh1', 'codex', {}, 'codex update')
    expect(useAgentCliUpdates.getState().runs[runKey('ssh1', 'codex')]).toMatchObject({ state: 'failed', message: '请升级目标服务后再升级 Agent' })
  })
})

describe('全部更新', () => {
  it('startableRows 只取可直接执行且没有进行中记录的行', () => {
    const byTarget = { a: { key: '{}', fetchedAt: 0, result: result() }, b: { key: '{}', fetchedAt: 0, result: result({ runnable: undefined }) } }
    const runs = { [runKey('a', 'codex')]: { state: 'failed' as const, command: 'x', message: 'm' } }
    const rows = cliUpdateRows(['a', 'b'], byTarget, runs, () => true)
    expect(startableRows(rows).map((row) => [row.targetId, row.agent])).toEqual([['a', 'claude']])
  })

  it('不同目标并行，同一目标逐个执行，先全部标为排队', async () => {
    const started: string[] = []
    const finishers: Array<() => void> = []
    request.mockImplementation(async (_method, params) => {
      const { targetId, method, params: args } = params as { targetId: string; method: string; params: { agent: string } }
      if (method === 'agent.updates') return result()
      started.push(`${targetId}:${args.agent}`)
      return new Promise((resolve) => finishers.push(() => resolve({ ok: true, command: 'c', after: '9.0.0', latest: '9.0.0' })))
    })
    const done = useAgentCliUpdates.getState().runAll([
      { targetId: 'a', agent: 'claude', params: {}, command: 'claude update' },
      { targetId: 'a', agent: 'pi', params: {}, command: 'npm i pi' },
      { targetId: 'b', agent: 'claude', params: {}, command: 'claude update' },
    ])
    await vi.waitFor(() => expect(started).toEqual(['a:claude', 'b:claude']))
    expect(useAgentCliUpdates.getState().runs[runKey('a', 'pi')]?.state).toBe('queued')
    finishers.shift()!()
    await vi.waitFor(() => expect(started).toEqual(['a:claude', 'b:claude', 'a:pi']))
    for (const finish of finishers.splice(0)) finish()
    await done
    expect(useAgentCliUpdates.getState().runs).toEqual({})
  })
})
