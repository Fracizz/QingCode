import { describe, expect, it, vi } from 'vitest'
import { AgentUpdateError, runUpdateCommand, updateAgent, type UpdateDeps, type UpdateRun } from './update'
import { createUpdatesChecker, type UpdatesDeps } from './updates'
import type { LatestEntry } from './updatesLogic'
import type { NpmRun } from './installLogic'
import type { VersionRun } from './logic'

const versionOk = (stdout: string): VersionRun => ({ status: 0, stdout, stderr: '', timedOut: false })
const missing: VersionRun = { status: null, stdout: '', stderr: '', errorCode: 'ENOENT', timedOut: false }
const npmOk = (stdout: string): NpmRun => ({ status: 0, stdout, stderr: '', timedOut: false })

function setup(opts: { installed?: Record<string, string>; method?: 'npm' | 'native' | 'plain' | 'standalone'; run?: (n: { count: number }) => UpdateRun; files?: string[] } = {}) {
  const versions: Record<string, string> = { ...(opts.installed ?? { codex: '0.172.0' }) }
  const store: Record<string, LatestEntry> = {}
  const exe = (name: string): string => `/opt/bin/${name}`
  const real = (file: string): string => {
    if (opts.method === 'native') return '/home/me/.local/share/claude/versions/1'
    if (opts.method === 'plain') return file
    if (opts.method === 'standalone') return '/home/me/.codex/packages/standalone/releases/0.172.0-x86_64-unknown-linux-musl/bin/codex'
    return `/usr/lib/node_modules/@openai/codex/bin/${file.split('/').pop()}.js`
  }
  const updates: UpdatesDeps = {
    now: () => 1_000_000_000_000,
    env: { platform: 'linux', pathValue: '/opt/bin', delimiter: ':', home: '/home/me' },
    exists: (file) => Object.keys(versions).some((agent) => file === exe(agent)) || file === '/opt/bin/npm' || !!opts.files?.includes(file),
    runVersion: async (file) => {
      const name = Object.keys(versions).find((agent) => file === exe(agent))
      return name ? versionOk(`${name} ${versions[name]}`) : missing
    },
    realpath: async (file) => real(file),
    runNpm: async (_npm, args) => (args[0] === 'prefix' ? npmOk('/usr\n') : npmOk('0.173.0\n')),
    httpGet: async () => { throw new Error('不应联网') },
    readCache: () => ({ ...store }),
    writeCache: (entries) => { Object.assign(store, entries) },
  }
  const counter = { count: 0 }
  const run = vi.fn<UpdateDeps['run']>(async () => {
    counter.count += 1
    if (opts.run) return opts.run(counter)
    versions['codex'] = '0.173.0'
    return { status: 0, output: '', timedOut: false }
  })
  const checker = createUpdatesChecker(updates)
  const deps: UpdateDeps = { checker, updates, run }
  return { deps, run, versions }
}

const params = { agent: 'codex' as const, source: 'official' as const, paths: {} }

describe('updateAgent', () => {
  it('npm 安装：执行与 agent.install 相同的命令，以升级后的版本判定成功', async () => {
    const { deps, run } = setup()
    const result = await updateAgent(params, deps)
    expect(result).toEqual({
      ok: true,
      command: 'npm install --global @openai/codex@latest --registry=https://registry.npmjs.org/',
      before: '0.172.0', after: '0.173.0', latest: '0.173.0',
    })
    expect(run.mock.calls[0]![0]).toMatchObject({ command: '/opt/bin/npm', verbatim: false })
  })

  it('有多份 Node 时用装它的那份 npm 升级，不装到别的全局目录', async () => {
    const { deps, run } = setup({ files: ['/usr/bin/npm'] })
    await updateAgent(params, deps)
    expect(run.mock.calls[0]![0]).toMatchObject({ command: '/usr/bin/npm' })
  })

  it('版本没有变化：不看退出码，判失败并带上清理后的输出', async () => {
    const { deps } = setup({ run: () => ({ status: 0, output: '\u001b[31mEBUSY\u001b[0m\n', timedOut: false }) })
    const result = await updateAgent(params, deps)
    expect(result).toMatchObject({ ok: false, before: '0.172.0', after: '0.172.0', output: 'EBUSY' })
  })

  it('退出码非零但版本已升级仍算成功', async () => {
    const { deps, versions } = setup({ run: () => ({ status: 1, output: 'warn', timedOut: false }) })
    // 模拟升级器在报告警告前已经替换了程序。
    deps.run = vi.fn(async () => { versions['codex'] = '0.173.0'; return { status: 1, output: 'warn', timedOut: false } })
    const result = await updateAgent(params, deps)
    expect(result.ok).toBe(true)
    expect(result.output).toBeUndefined()
  })

  it('官方独立安装的 codex 走 codex update', async () => {
    const { deps, run } = setup({ method: 'standalone' })
    const result = await updateAgent(params, deps)
    expect(result.command).toBe('codex update')
    expect(run.mock.calls[0]![0]).toEqual({ command: '/opt/bin/codex', args: ['update'], verbatim: false })
  })

  it('手工放置的 codex（codex update 无法识别安装方式）不可执行', async () => {
    const { deps, run } = setup({ method: 'plain' })
    await expect(updateAgent(params, deps)).rejects.toMatchObject({ code: 'not_runnable' })
    expect(run).not.toHaveBeenCalled()
  })

  it('未安装与不可执行分别报固定错误码，且不会执行命令', async () => {
    const none = setup({ installed: {} })
    await expect(updateAgent(params, none.deps)).rejects.toMatchObject({ code: 'not_installed' })
    const old = setup({ method: 'standalone', installed: { codex: '0.100.0' } })
    await expect(updateAgent(params, old.deps)).rejects.toMatchObject({ code: 'not_runnable' })
    expect(none.run).not.toHaveBeenCalled()
    expect(old.run).not.toHaveBeenCalled()
  })

  it('无法启动 npm、超时分别报错', async () => {
    const spawnFail = setup({ run: () => ({ status: null, output: '', errorCode: 'ENOENT', timedOut: false }) })
    await expect(updateAgent(params, spawnFail.deps)).rejects.toMatchObject({ code: 'npm_missing' })
    const timeout = setup({ run: () => ({ status: null, output: '', timedOut: true }) })
    const error = await updateAgent(params, timeout.deps).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AgentUpdateError)
    expect((error as AgentUpdateError).code).toBe('update_timeout')
  })
})

describe('runUpdateCommand', () => {
  it('收集输出与退出码', async () => {
    const run = await runUpdateCommand(
      { command: process.execPath, args: ['-e', 'console.log("hi");console.error("err")'], verbatim: false },
      { totalMs: 10_000, idleMs: 10_000 },
    )
    expect(run.status).toBe(0)
    expect(run.output).toContain('hi')
    expect(run.output).toContain('err')
  })

  it('无输出超过空闲上限即终止', async () => {
    const run = await runUpdateCommand(
      { command: process.execPath, args: ['-e', 'setTimeout(()=>{},30000)'], verbatim: false },
      { totalMs: 20_000, idleMs: 300 },
    )
    expect(run.timedOut).toBe(true)
  })
})
