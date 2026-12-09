import path from 'node:path'
import {
  AGENT_UPDATES_CACHE_MS,
  AGENT_UPDATES_FAILURE_CACHE_MS,
  agentInstallCommandText,
  isAgentInstallSource,
} from '@qn/protocol'
import type { AgentInstallSource, AgentKind, AgentUpdateMethod } from '@qn/protocol'

// agent.updates 的纯逻辑：参数校验、版本比较、安装方式识别、缓存有效期。
// 只涉及 `--version` 与 registry 查询的结果处理，不启动会话（合规 §7、R5、R9）。

const MAX_PATH_LENGTH = 4096

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export type UpdatesParams = {
  source: AgentInstallSource
  paths: Partial<Record<AgentKind, string>>
}

/**
 * 只接受白名单字段。路径为空串视为未配置；以 `[` 开头的测试钩子写法、含 NUL 或超长的值整体拒绝。
 * 返回 null 时 handler 报 params 错误。
 */
export function parseUpdatesParams(raw: unknown): UpdatesParams | null {
  const params = isRecord(raw) ? raw : {}
  const source = params.source ?? 'official'
  if (!isAgentInstallSource(source)) return null
  const paths: Partial<Record<AgentKind, string>> = {}
  for (const [agent, key] of [['codex', 'codexPath'], ['claude', 'claudePath'], ['pi', 'piPath']] as const) {
    const value = params[key]
    if (value === undefined || value === null) continue
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    if (trimmed.length > MAX_PATH_LENGTH || trimmed.includes('\0') || trimmed.startsWith('[')) return null
    if (trimmed) paths[agent] = trimmed
  }
  return { source, paths }
}

// ---------- 版本比较 ----------

type ParsedVersion = { core: [number, number, number]; pre: string[] }

const VERSION_PATTERN = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

/** 解析 semver 风格版本；缺少补丁位按 0 处理，非法值返回 null。 */
export function parseVersion(text: string): ParsedVersion | null {
  const match = VERSION_PATTERN.exec(text.trim())
  if (!match) return null
  const core: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)]
  if (!core.every((n) => Number.isSafeInteger(n))) return null
  const pre = match[4] ? match[4].split('.') : []
  if (pre.some((id) => id === '')) return null
  return { core, pre }
}

function comparePrerelease(a: string[], b: string[]): number {
  // 没有预发布后缀的版本高于带后缀的同一核心版本。
  if (a.length === 0 || b.length === 0) return a.length === b.length ? 0 : a.length === 0 ? 1 : -1
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i]
    const y = b[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNumeric = /^\d+$/.test(x)
    const yNumeric = /^\d+$/.test(y)
    if (xNumeric && yNumeric) {
      const diff = Number(x) - Number(y)
      if (diff !== 0) return diff > 0 ? 1 : -1
    } else if (xNumeric !== yNumeric) {
      // 数字标识低于字母标识。
      return xNumeric ? -1 : 1
    } else if (x !== y) {
      return x > y ? 1 : -1
    }
  }
  return 0
}

/** 比较两个版本；任一非法时返回 null。 */
export function compareVersions(a: string, b: string): number | null {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return null
  for (let i = 0; i < 3; i += 1) {
    const diff = left.core[i]! - right.core[i]!
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  return comparePrerelease(left.pre, right.pre)
}

/** latest 严格新于 installed 才算有更新；任一非法时不提示。 */
export function isNewerVersion(latest: string, installed: string): boolean {
  return compareVersions(latest, installed) === 1
}

/** 取 `npm view ... version` 输出里最后一个合法版本行（前面可能有 npm 警告）。 */
export function parseNpmViewVersion(output: string): string | undefined {
  const lines = output.split(/\r?\n/).map((line) => line.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (parseVersion(lines[i]!)) return lines[i]!.replace(/^v/, '')
  }
  return undefined
}

/** registry `/latest` 响应体里的 version 字段，非法返回 undefined。 */
export function parseRegistryLatest(body: string): string | undefined {
  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    return undefined
  }
  const version = isRecord(data) ? data.version : undefined
  return typeof version === 'string' && parseVersion(version) ? version.replace(/^v/, '') : undefined
}

/** 作用域包名里的 `/` 编码为 %2F，`@` 保留，npm 官方源与 npmmirror 都接受。 */
export function registryLatestUrl(registry: string, pkg: string): string {
  const base = registry.endsWith('/') ? registry : `${registry}/`
  return `${base}${pkg.replace('/', '%2F')}/latest`
}

// ---------- 安装方式识别 ----------

export type MethodInput = {
  agent: AgentKind
  source: AgentInstallSource
  /** 已安装可执行文件解析后的路径（未跟随符号链接） */
  executable: string
  /** 跟随符号链接后的真实路径；失败时与 executable 相同 */
  realPath: string
  platform: string
  home: string
  /** `npm prefix --global` 的结果；未知时缺省 */
  npmPrefix?: string
  /** 已安装版本；codex 的 `update` 子命令按它判断是否可用 */
  installed?: string
  /** 环境变量 CODEX_HOME；缺省为 `<home>/.codex`，官方独立安装器把程序放在它的 packages/standalone 下 */
  codexHome?: string
}

export type MethodResult = { method: AgentUpdateMethod; command?: string; runnable?: true }

/** Codex CLI 自 0.126.0 起有官方 `codex update` 子命令（已在 0.172.0 上核实）。 */
export const CODEX_UPDATE_SINCE = '0.126.0'

const BREW_PREFIXES = ['/opt/homebrew/', '/usr/local/Cellar/', '/usr/local/Caskroom/', '/home/linuxbrew/']
// Homebrew 上 codex、claude 以 cask 发布；pi 的包名无法确认，宁可不给命令。
const BREW_COMMANDS: Partial<Record<AgentKind, string>> = {
  codex: 'brew upgrade --cask codex',
  claude: 'brew upgrade --cask claude-code',
}
const NPM_PACKAGE_DIRS: Record<AgentKind, string> = {
  codex: 'node_modules/@openai/codex/',
  claude: 'node_modules/@anthropic-ai/claude-code/',
  pi: 'node_modules/@earendil-works/pi-coding-agent/',
}

/** 统一为正斜杠比较；Windows 路径不区分大小写。 */
function normalize(file: string, platform: string): string {
  const slashed = file.replace(/\\/g, '/')
  return platform === 'win32' ? slashed.toLowerCase() : slashed
}

function isUnder(file: string, dir: string, platform: string): boolean {
  const target = normalize(file, platform)
  const base = normalize(dir, platform).replace(/\/+$/, '')
  return base !== '' && (target === base || target.startsWith(`${base}/`))
}

/**
 * 按真实路径判断安装方式：npm 包目录 / npm 全局前缀 → npm；Claude 官方原生安装器 → native；
 * Homebrew 前缀 → brew；其余 unknown 且不给命令。判断顺序保证 `~/.local/bin/claude`
 * 指向 npm 包时仍归 npm。
 */
export function detectInstallMethod(input: MethodInput): MethodResult {
  const { agent, platform } = input
  const real = normalize(input.realPath, platform)
  const exe = normalize(input.executable, platform)

  const inNpmPackage = real.includes(`/${NPM_PACKAGE_DIRS[agent]}`)
  // 只有 Windows 的 npm 垫片（.cmd）是前缀目录里的普通文件，真实路径不进包目录；
  // POSIX 上 npm 全局命令都是指向 lib/node_modules 的符号链接，前缀 bin 里的普通文件
  // （如官方独立安装放到 /usr/local/bin/codex）不归 npm，否则 npm 升级会因 EEXIST 拒绝覆盖。
  const inNpmPrefix = platform === 'win32' && input.npmPrefix !== undefined &&
    (isUnder(input.realPath, input.npmPrefix, platform) || isUnder(input.executable, input.npmPrefix, platform))
  if (inNpmPackage || inNpmPrefix) {
    return { method: 'npm', command: agentInstallCommandText(agent, input.source), runnable: true }
  }

  if (agent === 'claude') {
    const p = platform === 'win32' ? path.win32 : path.posix
    const nativeBin = normalize(p.join(input.home, '.local', 'bin', platform === 'win32' ? 'claude.exe' : 'claude'), platform)
    const nativeVersions = p.join(input.home, '.local', 'share', 'claude')
    // 原生安装器的入口是 ~/.local/bin/claude（符号链接到 versions 目录，或 Windows 上的真实 exe）。
    if (isUnder(input.realPath, nativeVersions, platform) || real === nativeBin) {
      return { method: 'native', command: 'claude update', runnable: true }
    }
  }

  if (platform !== 'win32' && BREW_PREFIXES.some((prefix) => real.startsWith(prefix) || exe.startsWith(prefix))) {
    const command = BREW_COMMANDS[agent]
    return command ? { method: 'brew', command } : { method: 'unknown' }
  }
  // `codex update` 只认官方独立安装器的布局（及它自己能识别的包管理器），手工解压到
  // /opt 等目录的会报 “Could not detect the Codex installation method”，此时只显示版本。
  if (agent === 'codex' && isCodexStandalone(input) && input.installed &&
    (compareVersions(input.installed, CODEX_UPDATE_SINCE) ?? -1) >= 0) {
    return { method: 'unknown', command: 'codex update', runnable: true }
  }
  return { method: 'unknown' }
}

/**
 * 官方独立安装器（install.sh / install.ps1）把版本放在 `<CODEX_HOME>/packages/standalone/releases`，
 * 可见入口 `~/.local/bin/codex`（符号链接）或 Windows 的 `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`
 * （junction）都指回这里，真实路径落在该目录下即视为独立安装。
 */
function isCodexStandalone(input: MethodInput): boolean {
  const p = input.platform === 'win32' ? path.win32 : path.posix
  const codexHome = input.codexHome?.trim() || p.join(input.home, '.codex')
  const root = p.join(codexHome, 'packages', 'standalone')
  if (isUnder(input.realPath, root, input.platform) || isUnder(input.executable, root, input.platform)) return true
  // realpath 解析 junction 失败时的兜底：默认可见目录只由官方安装器创建。
  return input.platform === 'win32' &&
    isUnder(input.executable, p.join(input.home, 'AppData', 'Local', 'Programs', 'OpenAI', 'Codex', 'bin'), input.platform)
}

// ---------- 缓存 ----------

export type LatestEntry = {
  /** 联网查询完成时间（毫秒） */
  checkedAt: number
  latest?: string
  /** 失败简述；与 latest 互斥 */
  error?: string
}

export function latestCacheKey(agent: AgentKind, registry: string): string {
  return `${agent}|${registry}`
}

/** 成功缓存 24 小时，失败 1 小时；时钟回拨超过 5 分钟视为过期。 */
export function isEntryFresh(entry: LatestEntry, now: number): boolean {
  const age = now - entry.checkedAt
  if (age < -5 * 60 * 1000) return false
  return age < (entry.latest ? AGENT_UPDATES_CACHE_MS : AGENT_UPDATES_FAILURE_CACHE_MS)
}

/** 读盘后的结构校验，坏数据一律丢弃。 */
export function parseCacheFile(text: string): Record<string, LatestEntry> {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return {}
  }
  const entries = isRecord(data) && isRecord(data.entries) ? data.entries : {}
  const result: Record<string, LatestEntry> = {}
  for (const [key, value] of Object.entries(entries)) {
    if (!isRecord(value) || typeof value.checkedAt !== 'number' || !Number.isFinite(value.checkedAt)) continue
    const latest = typeof value.latest === 'string' && parseVersion(value.latest) ? value.latest : undefined
    const error = typeof value.error === 'string' ? value.error.slice(0, 200) : undefined
    if (!latest && !error) continue
    result[key] = { checkedAt: value.checkedAt, ...(latest ? { latest } : { error: error! }) }
  }
  return result
}
