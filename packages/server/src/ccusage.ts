import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, mkdtemp, readdir, readFile, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { MAX_USAGE_REPORT_BYTES, parseCcusageDaily, type AgentKind, type CcusageReport } from '@qn/protocol'
import { agentConfigEnv } from './agentHost'
import { ManagedToolPlugin } from './rgPlugin'

const CACHE_MS = 30_000
const TIMEOUT_MS = 12_000
const SCRATCH_MAX_AGE_MS = 24 * 60 * 60_000
const MAX_CACHE_ENTRIES = 24
const ENV_NAMES = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT', 'WINDIR',
  'TEMP', 'TMP', 'TMPDIR', 'TZ', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'PI_AGENT_DIR',
])

function usageEnv(agent: AgentKind, configDir?: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => {
    const name = process.platform === 'win32' ? key.toUpperCase() : key
    return ENV_NAMES.has(name) ? [[name, value]] : []
  }))
  const paths = (env.PATH ?? '').split(delimiter).map((item) => item.replace(/^"(.*)"$/, '$1')).filter(isAbsolute)
  env.PATH = paths.join(delimiter)
  env.CCUSAGE_TELEMETRY_DISABLED = '1'
  env.LOG_LEVEL = '0'
  if (agent === 'pi') {
    if (env.PI_CODING_AGENT_DIR) env.PI_AGENT_DIR = join(env.PI_CODING_AGENT_DIR, 'sessions')
    return env
  }
  return agentConfigEnv(env, agent === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR', configDir)
}

async function resolveCcusage(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const windows = process.platform === 'win32'
  const executable = windows ? 'ccusage.exe' : 'ccusage'
  const nativePackage = `ccusage-win32-${process.arch}`
  const appDataNpm = windows && env.APPDATA ? join(env.APPDATA, 'npm') : undefined
  const directories = [...(env.PATH ?? '').split(delimiter), ...(appDataNpm ? [appDataNpm] : [])]
  for (const directory of directories.filter(isAbsolute)) {
    const paths = [join(directory, executable)]
    // Windows 的 npm 全局安装可能只把 .cmd 放在 PATH；直接调用上游原生文件。
    if (windows) paths.push(
      join(directory, 'node_modules', 'ccusage', 'node_modules', '@ccusage', nativePackage, 'bin', executable),
      join(directory, 'node_modules', '@ccusage', nativePackage, 'bin', executable),
    )
    for (const path of paths) {
      try {
        if (!(await stat(path)).isFile()) continue
        await access(path, constants.X_OK)
        return path
      } catch { /* 继续检查下一个已安装路径。 */ }
    }
  }
  return undefined
}

function probeCcusageVersion(command: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(command, ['--offline', '--version'], {
      cwd: dirname(command), env: usageEnv('pi'), timeout: 3000, maxBuffer: 64 * 1024, windowsHide: true,
    }, (error, stdout) => resolve(error ? undefined : /^ccusage (\d+\.\d+\.\d+)(?:\s|$)/.exec(stdout)?.[1]))
  })
}

export function createCcusagePlugin(stateDir: string): ManagedToolPlugin {
  return new ManagedToolPlugin(stateDir, 'ccusage', async () => {
    const command = await resolveCcusage(usageEnv('pi'))
    const version = command && await probeCcusageVersion(command)
    return command && version ? { command, version } : undefined
  }, probeCcusageVersion)
}

/** 正常查询在 finally 中清理。这里只处理 daemon 异常退出后留在私有运行目录里的空配置。 */
export async function cleanCcusageScratch(runDir: string, now = Date.now()) {
  const cutoff = now - SCRATCH_MAX_AGE_MS
  const entries = await readdir(runDir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^qn-ccusage-[a-zA-Z0-9]{6}$/.test(entry.name)) continue
    const dir = join(runDir, entry.name)
    try {
      const info = await lstat(dir)
      if (!info.isDirectory() || info.mtimeMs > cutoff) continue
      const files = await readdir(dir)
      if (files.length) {
        if (files.length !== 1 || files[0] !== 'ccusage.json') continue
        const config = join(dir, files[0])
        const file = await lstat(config)
        if (!file.isFile() || file.mtimeMs > cutoff) continue
        if (file.size !== 0 && (file.size !== 2 || await readFile(config, 'utf8') !== '{}')) continue
        await unlink(config)
      }
      // 只移除空目录，遇到其他文件留待人工核对。
      await rmdir(dir)
    } catch { /* 文件已被回收或仍被占用，继续检查其他目录。 */ }
  }
}

async function readCcusage(
  agent: AgentKind, configDir: string | undefined, timeZone: string | undefined, plugin: ManagedToolPlugin, runDir: string,
): Promise<CcusageReport | null> {
  const env = usageEnv(agent, configDir)
  const command = await plugin.managedExecutable() ?? await resolveCcusage(env)
  if (!command) return null
  // 系统临时盘可能单独挂载且已满。daemon 用自己的运行目录隔离每次查询。
  const cwd = await mkdtemp(join(runDir, 'qn-ccusage-'))
  Object.assign(env, { TMPDIR: cwd, TMP: cwd, TEMP: cwd })
  try {
    // 跳过项目与用户的 ccusage 配置，查询只使用选定来源和固定参数。
    const config = join(cwd, 'ccusage.json')
    await writeFile(config, '{}', { mode: 0o600 })
    const args = [agent, 'daily', '--json', '--offline', '--no-cost', '--config', config]
    if (timeZone) args.push('--timezone', timeZone)
    // Codex 的自动速度识别会查配置文件。报表只用 token，固定价格档位即可。
    if (agent === 'codex') args.push('--speed', 'standard')
    const stdout = await new Promise<string | null>((resolve) => {
      execFile(command, args, { cwd, env, timeout: TIMEOUT_MS, maxBuffer: MAX_USAGE_REPORT_BYTES, windowsHide: true },
        (error, output) => resolve(error ? null : output))
    })
    const daily = stdout && parseCcusageDaily(JSON.parse(stdout) as unknown)
    return daily ? { source: 'ccusage', readAt: Date.now(), daily, ...(timeZone ? { timeZone } : {}) } : null
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined)
  }
}

export function createManagedCcusageReader(plugin: ManagedToolPlugin, runDir: string) {
  return createCcusageReader((agent, configDir, timeZone) => readCcusage(agent, configDir, timeZone, plugin, runDir))
}

export function createCcusageReader(run: (agent: AgentKind, configDir?: string, timeZone?: string) => Promise<CcusageReport | null>) {
  const cached = new Map<string, { until: number; report: CcusageReport | null }>()
  const pending = new Map<string, Promise<CcusageReport | null>>()
  return (agent: AgentKind, configDir?: string, refresh = false, timeZone?: string): Promise<CcusageReport | null> => {
    const key = JSON.stringify([agent, configDir, timeZone])
    const inflight = pending.get(key)
    if (inflight) return inflight
    const current = cached.get(key)
    if (!refresh && current && current.until > Date.now()) return Promise.resolve(current.report)
    if (pending.size >= MAX_CACHE_ENTRIES) return Promise.resolve(null)
    const request = run(agent, configDir, timeZone).catch(() => null).then((report) => {
      cached.delete(key)
      if (cached.size >= MAX_CACHE_ENTRIES) cached.delete(cached.keys().next().value!)
      cached.set(key, { until: Date.now() + CACHE_MS, report })
      return report
    }).finally(() => pending.delete(key))
    pending.set(key, request)
    return request
  }
}
