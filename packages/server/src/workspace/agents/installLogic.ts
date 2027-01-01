import path from 'node:path'
import type { AgentInstallParams, AgentKind } from '@qn/protocol'
import { CODEX_WINDOWS_SCRIPT_ARGS, isAgentInstallSource } from '@qn/protocol'

// agent.install 的纯逻辑：参数校验、npm 解析、命令拼装、安装位置推算、失败摘要。
// 只在用户点击后执行官方 npm 包或官方脚本安装；不改包、不碰凭据、不自动升级（合规 §7、R5）。

export type InstallEnv = {
  platform: string
  pathValue: string
  delimiter: string
  home: string
  programFiles?: string
  appData?: string
  localAppData?: string
  systemRoot?: string
  /** CODEX_INSTALL_DIR：官方脚本支持的自定义安装目录 */
  codexInstallDir?: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export function parseInstallParams(raw: unknown): AgentInstallParams | null {
  if (!isRecord(raw)) return null
  const agent = raw.agent
  if (agent !== 'codex' && agent !== 'claude' && agent !== 'pi') return null
  if (!isAgentInstallSource(raw.source)) return null
  if (raw.method === undefined || raw.method === 'npm') return { agent, source: raw.source }
  return raw.method === 'script' ? { agent, source: raw.source, method: 'script' } : null
}

/** 官方脚本目前只用于 Windows 上的 Codex（合规 §7）。 */
export function supportsInstallScript(agent: AgentKind, platform: string): boolean {
  return agent === 'codex' && platform === 'win32'
}

/** 固定使用系统自带的 Windows PowerShell，不从 PATH 查找。 */
export function buildScriptCommand(env: InstallEnv): NpmCommand {
  return {
    command: path.win32.join(env.systemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: [...CODEX_WINDOWS_SCRIPT_ARGS],
    verbatim: false,
  }
}

/** 官方脚本放置 codex.exe 的位置。 */
export function scriptInstalledExecutable(env: InstallEnv): string {
  const dir = env.codexInstallDir?.trim() ||
    path.win32.join(env.localAppData || path.win32.join(env.home, 'AppData', 'Local'), 'Programs', 'OpenAI', 'Codex', 'bin')
  return path.win32.join(dir, 'codex.exe')
}

/** npm 解析：PATH → Node 常见安装目录 → 裸名字。Windows 只认 npm.cmd，.ps1 不能直接启动。 */
export function npmCandidates(env: InstallEnv): string[] {
  const win = env.platform === 'win32'
  const p = win ? path.win32 : path.posix
  const name = win ? 'npm.cmd' : 'npm'
  const dirs = env.pathValue.split(env.delimiter).filter(Boolean)
  const extras = win
    ? [
        ...(env.programFiles ? [p.join(env.programFiles, 'nodejs')] : []),
        ...(env.appData ? [p.join(env.appData, 'npm')] : []),
      ]
    : [
        '/usr/local/bin',
        '/opt/homebrew/bin',
        p.join(env.home, '.local', 'bin'),
        p.join(env.home, '.npm-global', 'bin'),
        p.join(env.home, '.volta', 'bin'),
      ]
  const result: string[] = []
  const seen = new Set<string>()
  for (const dir of [...dirs, ...extras]) {
    const candidate = p.join(dir, name)
    const key = win ? candidate.toLowerCase() : candidate
    if (seen.has(key)) continue
    seen.add(key)
    result.push(candidate)
  }
  return result
}

export type NpmCommand = { command: string; args: string[]; verbatim: boolean }

/**
 * npm.cmd 必须经 cmd.exe 启动。参数只来自常量表（包名、镜像地址），
 * 路径里的引号先去掉，避免借引号拼接额外命令。
 */
export function buildNpmCommand(npm: string, args: readonly string[], platform: string, comspec = 'cmd.exe'): NpmCommand {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(npm)) {
    return {
      command: comspec,
      args: ['/d', '/s', '/c', `""${npm.replace(/"/g, '')}" ${args.join(' ')}"`],
      verbatim: true,
    }
  }
  return { command: npm, args: [...args], verbatim: false }
}

/** `npm prefix -g` 输出的最后一个非空行即全局前缀。 */
export function parseNpmPrefix(output: string): string | undefined {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  return lines.at(-1)
}

/** 按 npm 全局布局推算安装后的可执行文件。 */
export function installedExecutable(agent: AgentKind, prefix: string, platform: string): string {
  if (platform === 'win32') {
    // Claude 的全局 shim 是 .cmd，SDK 不接受，直接指向包内原生 exe。
    if (agent === 'claude') return path.win32.join(prefix, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
    return path.win32.join(prefix, `${agent}.cmd`)
  }
  return path.posix.join(prefix, 'bin', agent)
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g
const MAX_DETAIL_LINES = 12
const MAX_DETAIL_CHARS = 1500

/** 只回传 npm 的错误行摘要，限制长度；原始输出不进日志。 */
export function summarizeNpmFailure(stdout: string, stderr: string): string {
  const lines = `${stderr}\n${stdout}`.replace(ANSI, '').split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean)
  const errors = lines.filter((line) => /^npm (error|ERR!)/i.test(line))
  return clipDetail(errors.length > 0 ? errors : lines)
}

function clipDetail(lines: readonly string[]): string {
  const picked = lines.slice(-MAX_DETAIL_LINES).join('\n')
  return picked.length > MAX_DETAIL_CHARS ? picked.slice(picked.length - MAX_DETAIL_CHARS) : picked
}

/** 中文等系统上 Windows PowerShell 按本地代码页输出错误；不是合法 UTF-8 时按 GB18030 解码。 */
export function decodeScriptOutput(output: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(output)
  } catch {
    return new TextDecoder('gb18030').decode(output)
  }
}

export type NpmRun = { status: number | null; stdout: string; stderr: string; errorCode?: string; timedOut: boolean }

/** 把 npm 运行结果归类为固定文案（展示端翻译），附带裁剪后的 npm 错误摘要。 */
export function classifyInstallRun(run: NpmRun): { ok: true } | { ok: false; code: string; message: string; detail?: string } {
  if (run.timedOut) return { ok: false, code: 'install_timeout', message: '安装超时，请检查网络或切换安装源后重试' }
  if (run.errorCode === 'ENOENT') return { ok: false, code: 'npm_missing', message: '目标机未找到 npm，请先安装 Node.js' }
  if (run.errorCode) return { ok: false, code: 'install_failed', message: '无法启动 npm' }
  if (run.status === 0) return { ok: true }
  const detail = summarizeNpmFailure(run.stdout, run.stderr)
  if (/\bEACCES\b|\bEPERM\b/.test(detail)) {
    return { ok: false, code: 'install_permission', message: 'npm 全局目录没有写权限，请改用用户级 npm 目录或在终端以管理员身份安装', detail }
  }
  if (/\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b/.test(detail)) {
    return { ok: false, code: 'install_network', message: '无法连接安装源，请检查网络或切换安装源后重试', detail }
  }
  return { ok: false, code: 'install_failed', message: 'npm 安装失败', detail }
}

/** 归类官方脚本的运行结果；错误在 stderr，没有时才取 stdout。 */
export function classifyScriptRun(run: NpmRun): { ok: true } | { ok: false; code: string; message: string; detail?: string } {
  if (run.timedOut) return { ok: false, code: 'install_timeout', message: '安装超时，请检查网络后重试' }
  if (run.errorCode) return { ok: false, code: 'install_failed', message: '无法启动 PowerShell' }
  if (run.status === 0) return { ok: true }
  const text = run.stderr.trim() ? run.stderr : run.stdout
  const detail = clipDetail(text.replace(ANSI, '').split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean))
  return { ok: false, code: 'install_failed', message: '官方脚本安装失败', ...(detail ? { detail } : {}) }
}
