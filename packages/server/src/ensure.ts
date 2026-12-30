import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { redact } from '@qn/protocol'
import { IpcAuthError, IpcClient, IpcRequestError } from './client'
import {
  ensureRunDir,
  prepareRecoveryDir,
  readOrCreateToken,
  readToken,
  resolvePaths,
  type ServerPaths,
} from './paths'
import { BUILD_INFO, VERSION } from './version'
import { SESSION_ABI, pinBundle, pinWindowsProgram } from './runtimeFiles'
import { tryAcquireReplaceLock, type ReplaceLock } from './replaceLock'
import { replaceDecision, serverNeedsReplace, type BuildInfo } from './versionOrder'
import { readReplaceRecord, replaceCooling, writeReplaceRecord } from './replaceRecord'
import {
  clearUpgradeFailure,
  readGoodServer,
  recentUpgradeFailure,
  saveGoodServer,
  snapshotVersionedState,
  writeUpgradeFailure,
  type GoodServer,
} from './serverFallback'
import { needsJobBreakaway, spawnOutsideJob } from './windowsDetach'

export interface EnsureOptions {
  stateDir?: string
  replace?: boolean
  forceReplace?: boolean
  timeoutMs?: number
  /** 测试可覆盖：默认取当前进程运行的脚本路径。 */
  scriptPath?: string
  spawnProgram?: string
}

export interface EnsureResult {
  token: string
  version: string
  pid: number
  started: boolean
  /** 本地 IPC 地址（Windows 命名管道 / POSIX socket），本机客户端直接连它，避免复制命名规则。 */
  endpoint: string
  /** 旧版 daemon 仍在运行，后续可替换。 */
  stale?: true
  /** 本版本启动失败，已恢复旧版；冷却期内不会自动重试。 */
  upgradeFailed?: string
}

interface Probe {
  sessionAbi?: number
  client: IpcClient
  serverVersion: string
  builtAt?: number
}

const runningBuild = (probe: Probe): BuildInfo =>
  probe.builtAt === undefined ? { version: probe.serverVersion } : { version: probe.serverVersion, builtAt: probe.builtAt }

const PROBE_TIMEOUT_MS = 700
const RETRY_INTERVAL_MS = 100
const EXIT_WAIT_MS = 5_000
// 新安装后首次启动要等杀毒软件扫描，慢速电脑上会超过 10s。调用方的总时限须覆盖旧版退出与本时限之和。
const START_TIMEOUT_MS = 25_000
// 子进程发现已有实例会正常退出；那个实例可能刚启动，再等一会儿仍连不上才算失败。
const EXISTING_WAIT_MS = 8_000
/** 升级后再确认一次仍能应答，避免刚监听就崩溃的版本被当成启动成功。 */
const STABLE_WAIT_MS = 1_000
const KILL_WAIT_MS = 3_000

async function initialProbe(paths: ServerPaths): Promise<Probe | null> {
  if (paths.socketFile) return probeDaemon(paths)
  // 状态目录被清空也要先握手。新版 daemon 会在返回 auth 前写回凭据，重读后即可复用。
  readOrCreateToken(paths)
  try {
    return await probeDaemon(paths, true)
  } catch (err) {
    if (!(err instanceof IpcAuthError)) throw err
    await sleep(RETRY_INTERVAL_MS)
    return probeDaemon(paths, true)
  }
}

export async function ensure(options: EnsureOptions = {}): Promise<EnsureResult> {
  let paths = resolvePaths(options.stateDir)
  ensureRunDir(paths)
  let probe: Probe | null
  try {
    probe = await initialProbe(paths)
  } catch (err) {
    if (!(err instanceof IpcAuthError) || !prepareRecoveryDir(paths)) throw err
    paths = resolvePaths(options.stateDir)
    ensureRunDir(paths)
    probe = await initialProbe(paths)
  }
  let lock: ReplaceLock | null = null
  let replacedFrom: string | undefined
  const self: GoodServer = {
    version: VERSION,
    script: options.scriptPath ?? path.resolve(process.argv[1] ?? 'qn-server.cjs'),
    program: options.spawnProgram ?? process.execPath,
  }
  const failed = options.forceReplace ? null : recentUpgradeFailure(paths.runDir, VERSION)
  try {
    if (probe) {
      const stale = serverNeedsReplace(runningBuild(probe), BUILD_INFO)
      if (!(options.replace || options.forceReplace) || !stale || failed) {
        if (probe.serverVersion === VERSION) saveGoodServer(paths.runDir, self)
        if (!failed && probe.sessionAbi === SESSION_ABI && replaceDecision(runningBuild(probe), BUILD_INFO) === 'upgrade') {
          try {
            const { sha256 } = pinBundle(paths.stateDir, self)
            await probe.client.request('server.stage', { abi: SESSION_ABI, sha256 }, PROBE_TIMEOUT_MS)
          } catch {
            // The normal idle replacement remains available on staging failure.
          }
        }
        return finish(probe, paths, false, undefined, stale, stale ? failed?.reason : undefined)
      }
      lock = tryAcquireReplaceLock(paths.runDir)
      if (!lock) {
        // 另一台电脑正在替换：保持现状，普通替换稍后由空闲升级重试。
        if (options.forceReplace) {
          probe.client.close()
          throw new Error('另一台电脑正在更新目标机 Server，请稍后重试')
        }
        return finish(probe, paths, false, undefined, true)
      }
      // 拿锁前别的电脑可能刚换上更新的版本，锁内重新确认。
      probe.client.close()
      probe = await probeDaemon(paths)
      if (probe && !serverNeedsReplace(runningBuild(probe), BUILD_INFO)) return finish(probe, paths, false)
      // 分不出先后的两份构建刚互相替换过时先冷却，避免多台电脑轮流替换；强制更新不受限。
      if (probe && !options.forceReplace && replaceDecision(runningBuild(probe), BUILD_INFO) === 'unordered' &&
          replaceCooling(readReplaceRecord(paths.runDir), probe.serverVersion, Date.now())) {
        return finish(probe, paths, false, undefined, true)
      }
      replacedFrom = probe?.serverVersion
      if (probe) {
        if (options.forceReplace) {
          try {
            await probe.client.request('server.shutdown', undefined, PROBE_TIMEOUT_MS)
          } finally {
            probe.client.close()
          }
        } else {
          if (!(await requestIdleShutdown(probe.client))) {
            return finish(probe, paths, false, undefined, true)
          }
          probe.client.close()
        }
        probe = await waitForExit(paths)
        if (probe) return finishReplacement(probe, paths, false, options.forceReplace)
        // Windows 命名管道实例释放会略晚于进程退出。
        await sleep(RETRY_INTERVAL_MS)
      }
    }

    if (process.versions.electron && process.env.ELECTRON_RUN_AS_NODE === '1' && !options.spawnProgram) {
      try {
        self.script = pinBundle(paths.stateDir, self).script
        if (process.platform === 'win32') self.program = pinWindowsProgram(paths.stateDir, self.program, process.versions.electron)
      } catch {
        // Keep the original launch path available if local storage is full.
      }
    }
    const timeoutMs = options.timeoutMs ?? START_TIMEOUT_MS
    const good = readGoodServer(paths.runDir)
    const fallback = good && good.version !== VERSION ? good : null
    if (failed && fallback) {
      // 恢复出来的旧版空闲退出后，直接再用它启动，不必每次连接都先等新版失败。
      const { probe: ready, token } = await startDaemon(paths, fallback, timeoutMs)
      return finish(ready, paths, true, token, serverNeedsReplace(runningBuild(ready), BUILD_INFO), failed.reason)
    }
    const restoreState = fallback ? snapshotVersionedState(paths.stateDir) : undefined
    let started: StartedDaemon
    try {
      try {
        started = await startDaemon(paths, self, timeoutMs, lock !== null || fallback !== null)
      } catch (error) {
        if (options.spawnProgram || self.program === process.execPath || !(error instanceof DaemonStartError) || error.existing) throw error
        self.program = process.execPath
        started = await startDaemon(paths, self, timeoutMs, true)
      }
    } catch (err) {
      if (!fallback || !(err instanceof DaemonStartError) || err.existing) throw err
      const ready = await restorePrevious(paths, fallback, timeoutMs, restoreState)
      if (!ready) throw err
      writeUpgradeFailure(paths.runDir, { version: VERSION, at: Date.now(), reason: err.message })
      if (options.forceReplace) {
        ready.probe.client.close()
        throw new Error(`新版 Server 启动失败，已恢复旧版：${err.message}`)
      }
      return finish(ready.probe, paths, true, ready.token, serverNeedsReplace(runningBuild(ready.probe), BUILD_INFO), err.message)
    }
    const { probe: ready, token } = started
    if (ready.serverVersion === VERSION) {
      if (lock) writeReplaceRecord(paths.runDir, { from: replacedFrom ?? '', to: VERSION, at: Date.now() })
      clearUpgradeFailure(paths.runDir)
      saveGoodServer(paths.runDir, self)
    }
    return finishReplacement(ready, paths, true, options.forceReplace, token)
  } finally {
    lock?.release()
  }
}

interface StartedDaemon {
  probe: Probe
  token: string
}

class DaemonStartError extends Error {
  constructor(message: string, /** 已有别的实例占用，换一个版本也启动不了。 */ readonly existing = false) {
    super(message)
  }
}

/** 拉起 daemon 并等到可以应答。失败时结束自己拉起的进程，避免它继续占用 IPC 地址。 */
async function startDaemon(
  paths: ServerPaths, server: Pick<GoodServer, 'script' | 'program'>, timeoutMs: number, confirm = false,
): Promise<StartedDaemon> {
  const launch = spawnDaemon(paths, server)
  try {
    const started = await waitForDaemon(paths, launch, timeoutMs)
    if (!confirm) return started
    await sleep(STABLE_WAIT_MS)
    try {
      await started.probe.client.request('ping', undefined, PROBE_TIMEOUT_MS * 3)
      return started
    } catch {
      started.probe.client.close()
      throw new DaemonStartError(launch.failure ?? 'daemon 启动后很快停止响应')
    }
  } catch (err) {
    if (!(err instanceof DaemonStartError && err.existing)) await stopLaunched(launch)
    throw err
  }
}

async function waitForDaemon(paths: ServerPaths, launch: DaemonLaunch, timeoutMs: number): Promise<StartedDaemon> {
  let deadline = Date.now() + timeoutMs
  let existing = false
  while (Date.now() < deadline) {
    // 先记下退出状态再探测：退出后仍要探测一次，别的进程可能已拉起可用的 daemon。
    const { failure, exitCode } = launch
    const gone = launch.detached === true && !processAlive(launch.pid)
    const probe = await probeDaemon(paths)
    if (probe) {
      const token = readToken(paths)
      if (token) return { probe, token }
      probe.client.close()
    } else if (failure !== undefined) {
      throw new DaemonStartError(failure)
    } else if ((exitCode === 0 || gone) && !existing) {
      existing = true
      deadline = Math.min(deadline, Date.now() + EXISTING_WAIT_MS)
    }
    await sleep(RETRY_INTERVAL_MS)
  }
  // 经 WMI 拉起时拿不到退出码，分不清已有实例和启动失败，按失败处理，让调用方尝试恢复。
  if (existing && launch.detached) throw new DaemonStartError('daemon 启动后退出')
  throw existing
    ? new DaemonStartError('已有 QingCode Server 在运行，但无法连接。请注销或重启该电脑后重试', true)
    : new DaemonStartError('daemon 启动超时')
}

async function restorePrevious(
  paths: ServerPaths, previous: GoodServer, timeoutMs: number, restoreState?: () => void,
): Promise<StartedDaemon | null> {
  try {
    restoreState?.()
    return await startDaemon(paths, previous, timeoutMs)
  } catch {
    // 旧版也起不来时，新版的失败原因更有用，由调用方抛出。
    return null
  }
}

async function stopLaunched({ pid, failure, exitCode }: DaemonLaunch): Promise<void> {
  if (failure !== undefined || exitCode !== undefined || !processAlive(pid)) return
  try {
    process.kill(pid!, 'SIGKILL')
  } catch {
    return
  }
  const deadline = Date.now() + KILL_WAIT_MS
  while (processAlive(pid) && Date.now() < deadline) await sleep(RETRY_INTERVAL_MS)
}

function processAlive(pid: number | undefined): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function finishReplacement(
  probe: Probe, paths: ServerPaths, started: boolean, forceReplace?: boolean, token?: string,
): EnsureResult {
  const stale = serverNeedsReplace(runningBuild(probe), BUILD_INFO)
  if (stale && forceReplace) {
    probe.client.close()
    throw new Error('旧版 Server 仍在运行，强制更新未完成')
  }
  return finish(probe, paths, started, token, stale)
}

function finish(
  probe: Probe,
  paths: ServerPaths,
  started: boolean,
  token = readToken(paths),
  stale = false,
  upgradeFailed?: string,
): EnsureResult {
  const result: EnsureResult = {
    token: token ?? '',
    version: probe.serverVersion,
    pid: probe.client.pid,
    started,
    endpoint: paths.endpoint,
    ...(stale ? { stale: true as const } : {}),
    ...(upgradeFailed ? { upgradeFailed } : {}),
  }
  probe.client.close()
  return result
}

async function probeDaemon(paths: ServerPaths, checkAuth = false): Promise<Probe | null> {
  const token = readToken(paths)
  if (!token) return null
  let client: IpcClient | null = null
  try {
    client = await IpcClient.connect(paths, token, PROBE_TIMEOUT_MS)
    const ping = (await client.request('ping', undefined, PROBE_TIMEOUT_MS)) as {
      sessionAbi?: number
      serverVersion?: unknown
      builtAt?: unknown
    } | null
    const serverVersion = typeof ping?.serverVersion === 'string' ? ping.serverVersion : VERSION
    const builtAt = typeof ping?.builtAt === 'number' ? ping.builtAt : undefined
    return { client, serverVersion, builtAt, sessionAbi: ping?.sessionAbi }
  } catch (err) {
    client?.close()
    if (checkAuth && err instanceof IpcAuthError) throw err
    return null
  }
}

async function requestIdleShutdown(client: IpcClient): Promise<boolean> {
  try {
    const status = await client.request('codex.status', undefined, PROBE_TIMEOUT_MS) as {
      activeTurns?: unknown
    } | null
    if (status?.activeTurns !== 0) return false
    // 有些旧版支持终端，但还不会按 whenIdle 拒绝替换请求。
    const terminalState = await client.request('term.list', undefined, PROBE_TIMEOUT_MS).catch((err: unknown) => {
      if (err instanceof IpcRequestError && err.code === 'method') return { terminals: [] }
      throw err
    }) as { terminals?: Array<{ alive?: unknown }> } | null
    if (!Array.isArray(terminalState?.terminals) || terminalState.terminals.some((term) => typeof term?.alive !== 'boolean')) return false
    if (terminalState.terminals.some((term) => term.alive)) {
      // 只有 daemon 知道终端是否可续接、有无草稿或待审批。旧版不支持或仍忙时保留原连接。
      await client.request('server.awaitIdle', undefined, PROBE_TIMEOUT_MS)
    }
    // 旧版 daemon 的 whenIdle 可能未把运行配置计入保护。
    const runState = await client.request('run.list', undefined, PROBE_TIMEOUT_MS).catch((err: unknown) => {
      if (err instanceof IpcRequestError && err.code === 'method') return { runs: [] }
      throw err
    }) as { runs?: Array<{ endedAt?: unknown }> } | null
    if (!Array.isArray(runState?.runs) || runState.runs.some((run) => typeof run?.endedAt !== 'number')) {
      return false
    }
    await client.request('server.shutdown', { whenIdle: true }, PROBE_TIMEOUT_MS)
    return true
  } catch {
    // 无法确认旧进程已接受关闭时，先维持现有连接。
    return false
  }
}

async function waitForExit(paths: ServerPaths): Promise<Probe | null> {
  const deadline = Date.now() + EXIT_WAIT_MS
  while (Date.now() < deadline) {
    const probe = await probeDaemon(paths)
    if (!probe) return null
    probe.client.close()
    await sleep(RETRY_INTERVAL_MS)
  }
  return probeDaemon(paths)
}

interface DaemonLaunch {
  pid?: number
  /** 经 WMI 拉起，不是子进程：只能按 PID 判断是否已退出。 */
  detached?: true
  exitCode?: number
  /** 子进程未能启动或异常退出的原因。经 WMI 拉起时拿不到。 */
  failure?: string
}

function spawnDaemon(paths: ServerPaths, { script, program }: Pick<GoodServer, 'script' | 'program'>): DaemonLaunch {
  const args = [script, 'daemon', '--state-dir', paths.stateDir]
  const launch: DaemonLaunch = {}
  if (needsJobBreakaway()) {
    const pid = spawnOutsideJob(program, args)
    if (pid !== null) return { pid, detached: true }
  }
  // 用文件而不是管道：ensure 退出后管道断开，daemon 再写 stderr 会出错。
  const stderr = openStderr(paths)
  const child = spawn(program, args, {
    detached: true,
    stdio: ['ignore', 'ignore', stderr ?? 'ignore'],
    windowsHide: true,
    // 本机 Electron 以 ELECTRON_RUN_AS_NODE=1 运行，子 daemon 必须继承该变量。
    env: { ...process.env },
  })
  if (stderr !== undefined) fs.closeSync(stderr)
  if (child.pid !== undefined) launch.pid = child.pid
  child.on('error', (err: Error) => {
    launch.failure = `无法拉起 daemon: ${err.message}`
  })
  child.on('exit', (code, signal) => {
    if (code === 0) {
      launch.exitCode = 0
      return
    }
    const detail = stderr === undefined ? '' : startupError(paths)
    const status = String(code ?? signal)
    launch.failure = detail ? `daemon 启动后退出（${status}）：${detail}` : `daemon 启动后退出（${status}）`
  })
  child.unref()
  return launch
}

function openStderr(paths: ServerPaths): number | undefined {
  try {
    return fs.openSync(paths.daemonStderr, 'w', 0o600)
  } catch {
    return undefined
  }
}

/** 只取一行原因：自身报错带 qn-server 前缀，Node 崩溃取首个 Error 行。 */
function startupError(paths: ServerPaths): string {
  try {
    const lines = fs.readFileSync(paths.daemonStderr, 'utf8').split(/\r?\n/)
    const own = lines.find((line) => line.startsWith('qn-server: '))?.slice('qn-server: '.length)
    return redact(own ?? lines.find((line) => /Error\b.*:/.test(line)) ?? '').trim().slice(0, 500)
  } catch {
    return ''
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
