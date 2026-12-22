import { spawn } from 'node:child_process'
import fs from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { AGENT_INSTALL_PACKAGES, AGENT_INSTALL_REGISTRIES } from '@qn/protocol'
import type { AgentInstallSource, AgentKind, AgentUpdateInfo, AgentUpdatesResult } from '@qn/protocol'
import { npmGlobalBin, withCompanionNode } from '../../nodePath'
import { npmCandidates, parseNpmPrefix, type InstallEnv, type NpmRun } from './installLogic'
import { runNpm } from './install'
import {
  buildVersionCommand,
  classifyVersionRun,
  isBareName,
  probeCandidates,
  type ProbeEnv,
  type VersionRun,
} from './logic'
import {
  detectInstallMethod,
  isEntryFresh,
  isNewerVersion,
  latestCacheKey,
  parseCacheFile,
  parseNpmViewVersion,
  parseRegistryLatest,
  registryLatestUrl,
  type LatestEntry,
  type UpdatesParams,
} from './updatesLogic'

// agent.updates 的 I/O：读本地 --version、联网查最新版本、落盘缓存。
// 只运行 `--version`、`npm view` 与 HTTPS GET，不启动会话、不触发 hooks/MCP/登录，不自动升级（R5、R9）。

const AGENTS: readonly AgentKind[] = ['codex', 'claude', 'pi']
const VERSION_TIMEOUT_MS = 3_000
const NPM_VIEW_TIMEOUT_MS = 15_000
const HTTPS_TIMEOUT_MS = 10_000
const MAX_BODY_BYTES = 2 * 1024 * 1024
const PREFIX_TIMEOUT_MS = 15_000
const PREFIX_OK_TTL_MS = 10 * 60 * 1000
const PREFIX_FAIL_TTL_MS = 60 * 1000
export const UPDATES_CACHE_FILE = 'agent-updates.json'

export type InstalledAgent = { path: string; realPath: string; version?: string }
export type LatestResult = { latest: string } | { error: string }

export interface UpdatesDeps {
  now(): number
  env: ProbeEnv & InstallEnv
  exists(file: string): boolean
  runVersion(file: string): Promise<VersionRun>
  realpath(file: string): Promise<string>
  runNpm(npm: string, args: readonly string[], timeoutMs: number): Promise<NpmRun>
  httpGet(url: string, timeoutMs: number): Promise<{ status: number; body: string }>
  readCache(): Record<string, LatestEntry>
  writeCache(entries: Record<string, LatestEntry>): void
  log?(message: string): void
  /** 环境变量 CODEX_HOME，用于识别 Codex 官方独立安装 */
  codexHome?: string
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function runVersion(file: string): Promise<VersionRun> {
  const spec = buildVersionCommand(file, process.platform, process.env['ComSpec'] ?? 'cmd.exe')
  return new Promise((resolve) => {
    let stdout = ''
    let timedOut = false
    let settled = false
    const finish = (run: VersionRun): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(run)
    }
    const child = spawn(spec.command, spec.args, {
      env: withCompanionNode(process.env, spec.command),
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
      ...(spec.verbatim ? { windowsVerbatimArguments: true } : {}),
    })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, VERSION_TIMEOUT_MS)
    child.stdout?.setEncoding('utf8')
    // 版本输出很短，超出上限的部分直接丢弃。
    child.stdout?.on('data', (chunk: string) => { if (stdout.length < 4096) stdout += chunk })
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({ status: null, stdout, stderr: '', errorCode: error.code ?? 'UNKNOWN', timedOut })
    })
    child.on('close', (status) => finish({ status, stdout, stderr: '', timedOut }))
  })
}

function httpGet(url: string, timeoutMs: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { accept: 'application/json', 'user-agent': 'qingcode-next' } }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        body += chunk
        if (body.length > MAX_BODY_BYTES) request.destroy(new Error('too_large'))
      })
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }))
      response.on('error', reject)
    })
    request.setTimeout(timeoutMs, () => request.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })))
    request.on('error', reject)
  })
}

function cacheFilePath(stateDir: string): string {
  return path.join(stateDir, UPDATES_CACHE_FILE)
}

export function fileCacheStore(stateDir: string): Pick<UpdatesDeps, 'readCache' | 'writeCache'> {
  const file = cacheFilePath(stateDir)
  return {
    readCache() {
      try {
        return parseCacheFile(fs.readFileSync(file, 'utf8'))
      } catch {
        return {}
      }
    },
    writeCache(entries) {
      // 缓存只是优化，写失败不影响本次结果。
      try {
        fs.mkdirSync(stateDir, { recursive: true })
        const tmp = `${file}.tmp`
        fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, entries })}\n`, 'utf8')
        fs.renameSync(tmp, file)
      } catch {
        // ignore
      }
    },
  }
}

export function defaultUpdatesDeps(stateDir: string, log?: (message: string) => void): UpdatesDeps {
  return {
    now: () => Date.now(),
    env: {
      platform: process.platform,
      pathValue: process.env['PATH'] ?? '',
      delimiter: path.delimiter,
      home: os.homedir(),
      ...(process.env['LOCALAPPDATA'] ? { localAppData: process.env['LOCALAPPDATA'] } : {}),
      ...(process.env['APPDATA'] ? { appData: process.env['APPDATA'] } : {}),
      ...(process.env['ProgramFiles'] ? { programFiles: process.env['ProgramFiles'] } : {}),
    },
    exists: isExecutable,
    runVersion,
    realpath: (file) => fs.promises.realpath(file),
    runNpm,
    httpGet,
    ...fileCacheStore(stateDir),
    ...(log ? { log } : {}),
    ...(process.env['CODEX_HOME'] ? { codexHome: process.env['CODEX_HOME'] } : {}),
  }
}

/** 依次尝试候选可执行文件，第一个能读到 --version 的即为已安装程序。 */
export async function findInstalled(agent: AgentKind, explicit: string | undefined, deps: UpdatesDeps): Promise<InstalledAgent | undefined> {
  for (const candidate of probeCandidates(agent, explicit, deps.env)) {
    if (!isBareName(candidate) && !deps.exists(candidate)) continue
    const outcome = classifyVersionRun(await deps.runVersion(candidate))
    if (!outcome.ok) continue
    const realPath = isBareName(candidate) ? candidate : await deps.realpath(candidate).catch(() => candidate)
    return { path: candidate, realPath, ...(outcome.version ? { version: outcome.version } : {}) }
  }
  return undefined
}

/**
 * 升级时传入已安装程序的真实路径：一台机器可能有多份 Node（nvm 多版本、独立解压的 Node），
 * 必须用装它的那份 npm，否则新版本会装到别的全局目录，当前使用的那份不变。
 */
export function npmCommand(deps: UpdatesDeps, installedRealPath?: string): string {
  const name = deps.env.platform === 'win32' ? 'npm.cmd' : 'npm'
  const owner = installedRealPath && deps.env.platform !== 'win32' ? npmGlobalBin(installedRealPath) : undefined
  if (owner && deps.exists(`${owner}/npm`)) return `${owner}/npm`
  return npmCandidates(deps.env).find((candidate) => deps.exists(candidate)) ?? name
}

function httpErrorText(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ETIMEDOUT' || (error as Error | undefined)?.message === 'timeout') return '查询超时'
  return '无法连接 registry'
}

/** 先用 `npm view`（沿用用户的 npm 代理配置），不可用或失败再直接 HTTPS 查询 registry。 */
export async function queryLatest(agent: AgentKind, registry: string, deps: UpdatesDeps): Promise<LatestResult> {
  const pkg = AGENT_INSTALL_PACKAGES[agent]
  const run = await deps.runNpm(npmCommand(deps), ['view', pkg, 'version', `--registry=${registry}`], NPM_VIEW_TIMEOUT_MS)
    .catch((): NpmRun => ({ status: null, stdout: '', stderr: '', errorCode: 'UNKNOWN', timedOut: false }))
  if (run.status === 0 && !run.errorCode && !run.timedOut) {
    const latest = parseNpmViewVersion(run.stdout)
    if (latest) return { latest }
  }
  try {
    const response = await deps.httpGet(registryLatestUrl(registry, pkg), HTTPS_TIMEOUT_MS)
    if (response.status !== 200) return { error: `registry 返回 ${response.status}` }
    const latest = parseRegistryLatest(response.body)
    return latest ? { latest } : { error: 'registry 响应中没有有效版本号' }
  } catch (error) {
    return { error: httpErrorText(error) }
  }
}

export type InspectedAgent = {
  info: AgentUpdateInfo
  /** 已安装可执行文件；未安装时缺省 */
  installed?: InstalledAgent
}

export interface UpdatesChecker {
  check(params: UpdatesParams): Promise<AgentUpdatesResult>
  /** 单个 Agent 的完整检测结果，agent.update 用它决定要执行的命令。 */
  inspect(agent: AgentKind, params: UpdatesParams): Promise<InspectedAgent>
}

/**
 * 同一个 daemon 共用一个实例：缓存按 (agent, registry) 记录，成功 24 小时、失败 1 小时；
 * 并发调用合并为同一次联网查询。已安装版本每次都重新读取，升级后提示立刻消失。
 */
export function createUpdatesChecker(deps: UpdatesDeps): UpdatesChecker {
  let cache: Record<string, LatestEntry> | undefined
  const inflight = new Map<string, Promise<LatestEntry>>()
  let prefix: { value: string | undefined; expiresAt: number } | undefined

  const entries = (): Record<string, LatestEntry> => (cache ??= deps.readCache())

  const latestFor = (agent: AgentKind, registry: string): Promise<LatestEntry> => {
    const key = latestCacheKey(agent, registry)
    const cached = entries()[key]
    if (cached && isEntryFresh(cached, deps.now())) return Promise.resolve(cached)
    const active = inflight.get(key)
    if (active) return active
    const task = queryLatest(agent, registry, deps).then((result): LatestEntry => {
      const entry: LatestEntry = 'latest' in result
        ? { checkedAt: deps.now(), latest: result.latest }
        : { checkedAt: deps.now(), error: result.error }
      entries()[key] = entry
      deps.writeCache(entries())
      if ('error' in result) deps.log?.(`agent.updates 查询 ${agent} 最新版本失败: ${result.error}`) // i18n-ignore: 仅进日志
      return entry
    }).finally(() => { inflight.delete(key) })
    inflight.set(key, task)
    return task
  }

  const npmPrefix = async (): Promise<string | undefined> => {
    if (prefix && prefix.expiresAt > deps.now()) return prefix.value
    const run = await deps.runNpm(npmCommand(deps), ['prefix', '--global'], PREFIX_TIMEOUT_MS)
      .catch((): NpmRun => ({ status: null, stdout: '', stderr: '', errorCode: 'UNKNOWN', timedOut: false }))
    const value = run.status === 0 && !run.errorCode ? parseNpmPrefix(run.stdout) : undefined
    prefix = { value, expiresAt: deps.now() + (value ? PREFIX_OK_TTL_MS : PREFIX_FAIL_TTL_MS) }
    return value
  }

  const inspect = async (agent: AgentKind, source: AgentInstallSource, explicit: string | undefined, registry: string): Promise<{ info: AgentUpdateInfo; checkedAt?: number; installed?: InstalledAgent }> => {
    const installed = await findInstalled(agent, explicit, deps)
    if (!installed) return { info: { agent, updateAvailable: false, method: 'unknown' } }
    const base = {
      agent,
      source,
      executable: installed.path,
      realPath: installed.realPath,
      platform: deps.env.platform,
      home: deps.env.home,
      ...(installed.version ? { installed: installed.version } : {}),
      ...(deps.codexHome ? { codexHome: deps.codexHome } : {}),
    }
    let detected = detectInstallMethod(base)
    // 仅 Windows 在路径特征无法判定时才启动 npm 取全局前缀（npm.cmd 垫片属于这种情况）；
    // POSIX 上 npm 安装必然经符号链接指向包目录，前缀判定不会改变结果。
    if (detected.method === 'unknown' && deps.env.platform === 'win32') {
      const globalPrefix = await npmPrefix()
      if (globalPrefix) detected = detectInstallMethod({ ...base, npmPrefix: globalPrefix })
    }
    const entry = await latestFor(agent, registry)
    const updateAvailable = !!installed.version && !!entry.latest && isNewerVersion(entry.latest, installed.version)
    return {
      checkedAt: entry.checkedAt,
      installed,
      info: {
        agent,
        ...(installed.version ? { installed: installed.version } : {}),
        ...(entry.latest ? { latest: entry.latest } : {}),
        updateAvailable,
        method: detected.method,
        ...(detected.command ? { command: detected.command } : {}),
        ...(detected.runnable ? { runnable: true } : {}),
        ...(entry.error ? { error: entry.error } : {}),
      },
    }
  }

  return {
    async inspect(agent, params) {
      const { info, installed } = await inspect(agent, params.source, params.paths[agent], AGENT_INSTALL_REGISTRIES[params.source])
      return { info, ...(installed ? { installed } : {}) }
    },
    async check(params) {
      const registry = AGENT_INSTALL_REGISTRIES[params.source]
      const results = await Promise.all(AGENTS.map((agent) => inspect(agent, params.source, params.paths[agent], registry)))
      const stamps = results.flatMap((result) => (result.checkedAt === undefined ? [] : [result.checkedAt]))
      // 没有任何已安装的 Agent 时退回缓存里最近一次查询时间，没有记录则为 0。
      const fallback = AGENTS.flatMap((agent) => entries()[latestCacheKey(agent, registry)]?.checkedAt ?? [])
      return { checkedAt: Math.max(0, ...(stamps.length > 0 ? stamps : fallback)), agents: results.map((result) => result.info) }
    },
  }
}
