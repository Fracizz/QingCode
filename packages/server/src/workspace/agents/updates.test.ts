import { describe, expect, it, vi } from 'vitest'
import { AGENT_INSTALL_REGISTRIES, agentInstallCommandText } from '@qn/protocol'
import {
  createUpdatesChecker,
  defaultUpdatesDeps,
  queryLatest,
  type UpdatesDeps,
} from './updates'
import type { LatestEntry } from './updatesLogic'
import type { NpmRun } from './installLogic'
import type { VersionRun } from './logic'

const HOUR = 60 * 60 * 1000
const npmOk = (stdout: string): NpmRun => ({ status: 0, stdout, stderr: '', timedOut: false })
const npmMissing: NpmRun = { status: null, stdout: '', stderr: '', errorCode: 'ENOENT', timedOut: false }
const versionOk = (stdout: string): VersionRun => ({ status: 0, stdout, stderr: '', timedOut: false })
const versionMissing: VersionRun = { status: null, stdout: '', stderr: '', errorCode: 'ENOENT', timedOut: false }

function makeDeps(overrides: Partial<UpdatesDeps> & { installed?: Record<string, string> } = {}) {
  const clock = { value: 1_000_000_000_000 }
  const store: Record<string, LatestEntry> = {}
  const installed = overrides.installed ?? { codex: 'codex-cli 0.172.0', claude: '2.1.331 (Claude Code)' }
  const deps: UpdatesDeps = {
    now: () => clock.value,
    env: { platform: 'linux', pathValue: '/opt/bin', delimiter: ':', home: '/home/me' },
    exists: (file) => Object.keys(installed).some((agent) => file === `/opt/bin/${agent}`) || file === '/opt/bin/npm',
    runVersion: async (file) => {
      const agent = Object.keys(installed).find((name) => file === `/opt/bin/${name}`)
      return agent ? versionOk(installed[agent]!) : versionMissing
    },
    realpath: async (file) => (file === '/opt/bin/codex' ? '/usr/lib/node_modules/@openai/codex/bin/codex.js' : file),
    runNpm: async (_npm, args) => {
      if (args[0] === 'prefix') return npmOk('/usr\n')
      return npmOk(args[1] === '@openai/codex' ? '0.173.0\n' : args[1] === '@anthropic-ai/claude-code' ? '2.1.331\n' : '1.0.0\n')
    },
    httpGet: async () => { throw new Error('不应联网') },
    readCache: () => ({ ...store }),
    writeCache: (entries) => { Object.assign(store, entries) },
    ...overrides,
  }
  return { deps, clock, store }
}

describe('queryLatest', () => {
  it('优先 npm view，参数带 registry', async () => {
    const { deps } = makeDeps()
    const spy = vi.fn(deps.runNpm)
    const result = await queryLatest('codex', AGENT_INSTALL_REGISTRIES.china, { ...deps, runNpm: spy })
    expect(result).toEqual({ latest: '0.173.0' })
    expect(spy).toHaveBeenCalledWith('/opt/bin/npm', ['view', '@openai/codex', 'version', '--registry=https://registry.npmmirror.com/'], 15_000)
  })

  it('npm 不可用时回退 HTTPS GET /latest', async () => {
    const { deps } = makeDeps()
    const httpGet = vi.fn(async () => ({ status: 200, body: '{"version":"0.174.0"}' }))
    const result = await queryLatest('codex', AGENT_INSTALL_REGISTRIES.official, { ...deps, runNpm: async () => npmMissing, httpGet })
    expect(result).toEqual({ latest: '0.174.0' })
    expect(httpGet).toHaveBeenCalledWith('https://registry.npmjs.org/@openai%2Fcodex/latest', 10_000)
  })

  it('两条路径都失败时返回不含地址的简短原因', async () => {
    const { deps } = makeDeps()
    const timeout = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
    expect(await queryLatest('pi', AGENT_INSTALL_REGISTRIES.official, {
      ...deps, runNpm: async () => npmMissing, httpGet: async () => { throw timeout },
    })).toEqual({ error: '查询超时' })
    expect(await queryLatest('pi', AGENT_INSTALL_REGISTRIES.official, {
      ...deps, runNpm: async () => npmMissing, httpGet: async () => ({ status: 503, body: '' }),
    })).toEqual({ error: 'registry 返回 503' })
  })
})

describe('createUpdatesChecker', () => {
  const params = { source: 'official' as const, paths: {} }

  it('latest 高于 installed 才提示更新，并识别 npm 安装方式', async () => {
    const { deps } = makeDeps()
    const result = await createUpdatesChecker(deps).check(params)
    const codex = result.agents.find((a) => a.agent === 'codex')!
    expect(codex).toEqual({
      agent: 'codex', installed: '0.172.0', latest: '0.173.0', updateAvailable: true,
      method: 'npm', command: agentInstallCommandText('codex', 'official'), runnable: true,
    })
    const claude = result.agents.find((a) => a.agent === 'claude')!
    expect(claude).toMatchObject({ installed: '2.1.331', latest: '2.1.331', updateAvailable: false })
    expect(result.agents.find((a) => a.agent === 'pi')).toEqual({ agent: 'pi', updateAvailable: false, method: 'unknown' })
    expect(result.checkedAt).toBe(1_000_000_000_000)
  })

  it('24 小时内走缓存，不再联网；已安装版本仍每次重读', async () => {
    const { deps, clock } = makeDeps()
    const spy = vi.fn(deps.runNpm)
    const installed: Record<string, string> = { codex: 'codex-cli 0.172.0' }
    const checker = createUpdatesChecker({
      ...deps,
      runNpm: spy,
      runVersion: async (file) => (file === '/opt/bin/codex' ? versionOk(installed.codex!) : versionMissing),
    })
    await checker.check(params)
    const views = () => spy.mock.calls.filter(([, args]) => args[0] === 'view').length
    expect(views()).toBe(1)
    clock.value += 23 * HOUR
    installed.codex = 'codex-cli 0.173.0'
    const second = await checker.check(params)
    expect(views()).toBe(1)
    expect(second.agents[0]).toMatchObject({ installed: '0.173.0', latest: '0.173.0', updateAvailable: false })
    expect(second.checkedAt).toBe(1_000_000_000_000)
    clock.value += 2 * HOUR
    await checker.check(params)
    expect(views()).toBe(2)
  })

  it('失败也写缓存，1 小时内不重试，之后重试', async () => {
    const { deps, clock, store } = makeDeps({ installed: { codex: 'codex-cli 0.172.0' } })
    const runNpm = vi.fn(async (_npm: string, args: readonly string[]) => (args[0] === 'view' ? npmMissing : npmOk('/usr\n')))
    const httpGet = vi.fn(async () => ({ status: 503, body: '' }))
    const checker = createUpdatesChecker({ ...deps, runNpm, httpGet })
    const first = await checker.check(params)
    expect(first.agents[0]).toMatchObject({ updateAvailable: false, error: 'registry 返回 503' })
    expect(first.agents[0]!.latest).toBeUndefined()
    expect(store['codex|https://registry.npmjs.org/']).toMatchObject({ error: 'registry 返回 503' })
    clock.value += 30 * 60 * 1000
    await checker.check(params)
    expect(httpGet).toHaveBeenCalledTimes(1)
    clock.value += 40 * 60 * 1000
    await checker.check(params)
    expect(httpGet).toHaveBeenCalledTimes(2)
  })

  it('并发调用合并为同一次查询', async () => {
    const { deps } = makeDeps({ installed: { codex: 'codex-cli 0.172.0' } })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const runNpm = vi.fn(async (_npm: string, args: readonly string[]) => {
      if (args[0] === 'view') await gate
      return args[0] === 'view' ? npmOk('0.173.0\n') : npmOk('/usr\n')
    })
    const checker = createUpdatesChecker({ ...deps, runNpm })
    const pending = [checker.check(params), checker.check(params), checker.check(params)]
    await new Promise((resolve) => setTimeout(resolve, 10))
    release()
    const results = await Promise.all(pending)
    expect(runNpm.mock.calls.filter(([, args]) => args[0] === 'view')).toHaveLength(1)
    for (const result of results) expect(result.agents[0]!.latest).toBe('0.173.0')
  })

  it('registry 不同缓存相互独立', async () => {
    const { deps } = makeDeps({ installed: { codex: 'codex-cli 0.172.0' } })
    const spy = vi.fn(deps.runNpm)
    const checker = createUpdatesChecker({ ...deps, runNpm: spy })
    await checker.check(params)
    await checker.check({ source: 'china', paths: {} })
    expect(spy.mock.calls.filter(([, args]) => args[0] === 'view')).toHaveLength(2)
  })

  it('路径特征无法判定时才查 npm 全局前缀', async () => {
    const { deps } = makeDeps({ installed: { pi: '1.5.0' } })
    const runNpm = vi.fn(async (_npm: string, args: readonly string[]) => (args[0] === 'prefix' ? npmOk('/opt\n') : npmOk('1.6.0\n')))
    const result = await createUpdatesChecker({ ...deps, runNpm }).check(params)
    expect(runNpm.mock.calls.some(([, args]) => args[0] === 'prefix')).toBe(true)
    expect(result.agents.find((a) => a.agent === 'pi')).toMatchObject({ method: 'npm', updateAvailable: true })
  })

  it('读不到版本号时不提示更新', async () => {
    const { deps } = makeDeps({ installed: { codex: 'codex-cli' } })
    const result = await createUpdatesChecker(deps).check(params)
    expect(result.agents[0]).toMatchObject({ agent: 'codex', updateAvailable: false, latest: '0.173.0' })
    expect(result.agents[0]!.installed).toBeUndefined()
  })
})

describe('defaultUpdatesDeps', () => {
  it('缓存文件落在状态目录', () => {
    const deps = defaultUpdatesDeps('/nonexistent-state-dir-for-test')
    expect(deps.readCache()).toEqual({})
  })
})
