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
import { tryAcquireReplaceLock, type ReplaceLock } from './replaceLock'
import { replaceDecision, serverNeedsReplace, type BuildInfo } from './versionOrder'
import { readReplaceRecord, replaceCooling, writeReplaceRecord } from './replaceRecord'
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
}

interface Probe {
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
  try {
    if (probe) {
      const stale = serverNeedsReplace(runningBuild(probe), BUILD_INFO)
      if (!(options.replace || options.forceReplace) || !stale) {
        return finish(probe, paths, false, undefined, stale)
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

    const launch = spawnDaemon(paths, options)
    let deadline = Date.now() + (options.timeoutMs ?? START_TIMEOUT_MS)
    let existing = false
    while (Date.now() < deadline) {
      // 先记下退出状态再探测：退出后仍要探测一次，别的进程可能已拉起可用的 daemon。
      const { failure, exitCode } = launch
      const ready = await probeDaemon(paths)
      if (ready) {
        const token = readToken(paths)
        if (token) {
          if (lock && ready.serverVersion === VERSION) {
            writeReplaceRecord(paths.runDir, { from: replacedFrom ?? '', to: VERSION, at: Date.now() })
          }
          if (options.forceReplace) return finishReplacement(ready, paths, true, true, token)
          return finishReplacement(ready, paths, true, false, token)
        }
        ready.client.close()
      } else if (failure !== undefined) {
        throw new Error(failure)
      } else if (exitCode === 0 && !existing) {
        existing = true
        deadline = Math.min(deadline, Date.now() + EXISTING_WAIT_MS)
      }
      await sleep(RETRY_INTERVAL_MS)
    }
    throw new Error(existing
      ? '已有 QingCode Server 在运行，但无法连接。请注销或重启该电脑后重试'
      : 'daemon 启动超时')
  } finally {
    lock?.release()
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
): EnsureResult {
  const result: EnsureResult = {
    token: token ?? '',
    version: probe.serverVersion,
    pid: probe.client.pid,
    started,
    endpoint: paths.endpoint,
    ...(stale ? { stale: true as const } : {}),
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
      serverVersion?: unknown
      builtAt?: unknown
    } | null
    const serverVersion = typeof ping?.serverVersion === 'string' ? ping.serverVersion : VERSION
    const builtAt = typeof ping?.builtAt === 'number' ? ping.builtAt : undefined
    return builtAt === undefined ? { client, serverVersion } : { client, serverVersion, builtAt }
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
  exitCode?: number
  /** 子进程未能启动或异常退出的原因。经 WMI 拉起时拿不到，只能等超时。 */
  failure?: string
}

function spawnDaemon(paths: ServerPaths, options: EnsureOptions): DaemonLaunch {
  const script = options.scriptPath ?? path.resolve(process.argv[1] ?? 'qn-server.cjs')
  const args = [script, 'daemon', '--state-dir', paths.stateDir]
  const program = options.spawnProgram ?? process.execPath
  const launch: DaemonLaunch = {}
  if (needsJobBreakaway() && spawnOutsideJob(program, args)) return launch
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
