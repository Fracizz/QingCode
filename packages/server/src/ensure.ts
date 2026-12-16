import { spawn } from 'node:child_process'
import path from 'node:path'
import { IpcClient, IpcRequestError } from './client'
import {
  ensureRunDir,
  readDaemonJson,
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

export async function ensure(options: EnsureOptions = {}): Promise<EnsureResult> {
  const paths = resolvePaths(options.stateDir)
  ensureRunDir(paths)
  // daemon.json 可能是崩溃后残留的陈旧文件，是否活着以真实握手为准。
  void readDaemonJson(paths)

  let probe = await probeDaemon(paths)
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

    spawnDaemon(paths, options)
    const deadline = Date.now() + (options.timeoutMs ?? 10_000)
    while (Date.now() < deadline) {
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
      }
      await sleep(RETRY_INTERVAL_MS)
    }
    throw new Error('daemon 启动超时')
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

async function probeDaemon(paths: ServerPaths): Promise<Probe | null> {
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
  } catch {
    client?.close()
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

function spawnDaemon(paths: ServerPaths, options: EnsureOptions): void {
  const script = options.scriptPath ?? path.resolve(process.argv[1] ?? 'qn-server.cjs')
  const args = [script, 'daemon', '--state-dir', paths.stateDir]
  const program = options.spawnProgram ?? process.execPath
  if (needsJobBreakaway() && spawnOutsideJob(program, args)) return
  const child = spawn(program, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    // 本机 Electron 以 ELECTRON_RUN_AS_NODE=1 运行，子 daemon 必须继承该变量。
    env: { ...process.env },
  })
  child.on('error', (err: Error) => {
    process.stderr.write(`qn-server ensure: 无法拉起 daemon: ${err.message}\n`)
  })
  child.unref()
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
