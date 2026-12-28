import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcClient } from './client'
import { ensure } from './ensure'
import { resolvePaths } from './paths'
import { VERSION } from './version'

describe('ensure 启动失败', () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-ensure-'))
    // 经 SSH 登录运行测试时会改走 WMI 拉起，拿不到退出码与 stderr。
    vi.stubEnv('SSH_CONNECTION', '')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const start = (source: string, timeoutMs = 20_000) => {
    const scriptPath = path.join(root, 'daemon.cjs')
    fs.writeFileSync(scriptPath, source)
    return ensure({ stateDir: path.join(root, 'state'), scriptPath, spawnProgram: process.execPath, timeoutMs })
  }

  it('daemon 异常退出时立即报告原因，不等到超时', async () => {
    await expect(start("process.stderr.write('qn-server: 监听本地 IPC 失败: 重试次数耗尽\\n');process.exitCode = 1"))
      .rejects.toThrow('daemon 启动后退出（1）：监听本地 IPC 失败: 重试次数耗尽')
    await expect(start("require('./missing-module')")).rejects.toThrow(/daemon 启动后退出（1）：.*Cannot find module/)
    await expect(start('process.exit(3)')).rejects.toThrow(/^daemon 启动后退出（3）$/)
  }, 30_000)

  it('可执行文件无法启动时报告原因', async () => {
    await expect(ensure({
      stateDir: path.join(root, 'state'), scriptPath: 'x.cjs', spawnProgram: path.join(root, 'missing.exe'), timeoutMs: 20_000,
    })).rejects.toThrow(/无法拉起 daemon: .*ENOENT/)
  }, 30_000)

  it('已有实例占用但始终连不上时，提示与启动超时不同', async () => {
    await expect(start('', 2_000)).rejects.toThrow('已有 QingCode Server 在运行，但无法连接')
    await expect(start('setTimeout(() => {}, 1500)', 800)).rejects.toThrow('daemon 启动超时')
  }, 30_000)
})

describe('ensure 升级失败时恢复旧版', () => {
  let root = ''
  let oldBundle = ''
  let stateDir = ''
  const daemons = new Set<number>()

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-rollback-'))
    oldBundle = path.join(root, 'old.cjs')
    await build({
      entryPoints: [path.join(import.meta.dirname, 'main.ts')], outfile: oldBundle,
      bundle: true, platform: 'node', target: 'node18', format: 'cjs', logLevel: 'silent',
      define: { __QN_RELEASE_VERSION__: '"0.0.0"' },
    })
  }, 60_000)

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(root, 'state-'))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    for (const pid of daemons) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // 已退出。
      }
    }
    daemons.clear()
  })

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  const run = async (options: Parameters<typeof ensure>[0]) => {
    const result = await ensure({ stateDir, spawnProgram: process.execPath, timeoutMs: 6_000, ...options })
    daemons.add(result.pid)
    return result
  }
  /** 旧版自己执行 ensure，留下可用副本；随后删掉原脚本，模拟本机升级覆盖安装目录。 */
  const startOld = async () => {
    const script = path.join(stateDir, 'installed.cjs')
    fs.copyFileSync(oldBundle, script)
    const { execFileSync } = await import('node:child_process')
    const old = JSON.parse(execFileSync(process.execPath, [script, 'ensure', '--state-dir', stateDir], { encoding: 'utf8', windowsHide: true })) as
      { pid: number; version: string }
    daemons.add(old.pid)
    expect(old.version).toBe('0.0.0')
    fs.rmSync(script)
    return old
  }
  const script = (source: string) => {
    const file = path.join(stateDir, 'new.cjs')
    fs.writeFileSync(file, source)
    return file
  }

  it.each([
    ['直接退出', '', "process.stderr.write('qn-server: 缺少依赖\\n'); process.exit(1)", /缺少依赖/],
    ['经 WMI 拉起后退出', '10.0.0.1 1 10.0.0.2 22', 'process.exit(1)', /daemon 启动后退出/],
    ['一直没有响应', '', 'setInterval(() => {}, 1000)', /启动超时/],
  ])('新版%s', async (_label, ssh, source, reason) => {
    const old = await startOld()
    vi.stubEnv('SSH_CONNECTION', ssh)
    const schedules = path.join(stateDir, 'schedules.json')
    fs.writeFileSync(schedules, '{"version":1,"tasks":[],"blockedUntil":{}}')
    // 试运行的新版把状态文件迁移到旧版不认识的格式。
    const broken = script(`require('node:fs').writeFileSync(${JSON.stringify(schedules)}, '{"version":99}');${source}`)

    const restored = await run({ replace: true, scriptPath: broken })
    expect(restored).toMatchObject({ version: '0.0.0', started: true, stale: true, upgradeFailed: expect.stringMatching(reason) })
    expect(restored.pid).not.toBe(old.pid)
    expect(JSON.parse(fs.readFileSync(schedules, 'utf8'))).toMatchObject({ version: 1 })

    // 冷却期内不再中断恢复好的旧版。
    expect(await run({ replace: true, scriptPath: broken })).toMatchObject({ pid: restored.pid, started: false, upgradeFailed: expect.any(String) })
  }, 60_000)

  it('强制更新失败时报错但保留旧版，修好后可再次更新', async () => {
    await startOld()
    await expect(run({ forceReplace: true, scriptPath: script('process.exit(1)') })).rejects.toThrow('新版 Server 启动失败，已恢复旧版')
    const restored = await run({ scriptPath: script('process.exit(1)') })
    expect(restored).toMatchObject({ version: '0.0.0', started: false, stale: true })

    // 恢复的旧版退出后仍直接启动旧版，不再等新版失败。
    const paths = resolvePaths(stateDir)
    const client = await IpcClient.connect(paths, restored.token, 2_000)
    await client.request('server.shutdown', undefined, 2_000)
    client.close()
    await vi.waitFor(async () => {
      await expect(IpcClient.connect(paths, restored.token, 300)).rejects.toThrow()
    }, { timeout: 5_000 })
    expect(await run({ scriptPath: script('process.exit(1)') })).toMatchObject({ version: '0.0.0', started: true, upgradeFailed: expect.any(String) })

    const fixed = path.join(stateDir, 'fixed.cjs')
    fs.writeFileSync(fixed, fs.readFileSync(oldBundle, 'utf8').replaceAll('"0.0.0"', JSON.stringify(VERSION)))
    const updated = await run({ forceReplace: true, scriptPath: fixed })
    expect(updated).toMatchObject({ version: VERSION, started: true })
    expect(updated.upgradeFailed).toBeUndefined()
    expect(fs.existsSync(path.join(paths.runDir, 'upgrade-failed.json'))).toBe(false)
  }, 60_000)
})
