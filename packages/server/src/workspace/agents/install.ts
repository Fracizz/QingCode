import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AGENT_INSTALL_SCRIPT_AVAILABLE, AGENT_INSTALL_TIMEOUT_MS, agentInstallArgs } from '@qn/protocol'
import type { AgentInstallParams, AgentInstallResult } from '@qn/protocol'
import {
  buildNpmCommand,
  buildScriptCommand,
  classifyInstallRun,
  classifyScriptRun,
  decodeScriptOutput,
  installedExecutable,
  npmCandidates,
  parseNpmPrefix,
  scriptInstalledExecutable,
  supportsInstallScript,
  type InstallEnv,
  type NpmCommand,
  type NpmRun,
} from './installLogic'
import { withCompanionNode } from '../../nodePath'
import { probeAgent } from './probe'

const MAX_OUTPUT_BYTES = 256 * 1024
const PREFIX_TIMEOUT_MS = 15_000

/** 安装失败带固定错误码；detail 是裁剪后的安装程序错误行，只回给发起安装的客户端。 */
export class AgentInstallError extends Error {
  constructor(readonly code: string, message: string, readonly detail?: string) {
    super(detail ? `${message}\n${detail}` : message)
    this.name = 'AgentInstallError'
  }
}

export interface InstallDeps {
  env: InstallEnv
  exists(file: string): boolean
  runNpm(npm: string, args: readonly string[], timeoutMs: number): Promise<NpmRun>
  runScript(spec: NpmCommand, timeoutMs: number): Promise<NpmRun>
  probe(params: { agent: AgentInstallParams['agent']; path?: string }): { found: boolean; path: string; version?: string }
}

function defaultEnv(): InstallEnv {
  return {
    platform: process.platform,
    pathValue: process.env['PATH'] ?? '',
    delimiter: path.delimiter,
    home: os.homedir(),
    ...(process.env['ProgramFiles'] ? { programFiles: process.env['ProgramFiles'] } : {}),
    ...(process.env['APPDATA'] ? { appData: process.env['APPDATA'] } : {}),
    ...(process.env['LOCALAPPDATA'] ? { localAppData: process.env['LOCALAPPDATA'] } : {}),
    ...(process.env['SystemRoot'] ? { systemRoot: process.env['SystemRoot'] } : {}),
    ...(process.env['CODEX_INSTALL_DIR'] ? { codexInstallDir: process.env['CODEX_INSTALL_DIR'] } : {}),
  }
}

export function runNpm(npm: string, args: readonly string[], timeoutMs: number): Promise<NpmRun> {
  return runInstaller(buildNpmCommand(npm, args, process.platform, process.env['ComSpec'] ?? 'cmd.exe'), timeoutMs)
}

/** 官方脚本在输出被重定向时不会提问；这里再声明一次非交互，避免安装后启动 Codex 或卸载其他版本。 */
export function runScript(spec: NpmCommand, timeoutMs: number): Promise<NpmRun> {
  return runInstaller(spec, timeoutMs, { CODEX_NON_INTERACTIVE: '1' }, decodeScriptOutput)
}

function runInstaller(
  spec: NpmCommand,
  timeoutMs: number,
  extraEnv: Record<string, string> = {},
  decode: (output: Buffer) => string = (output) => output.toString('utf8'),
): Promise<NpmRun> {
  return new Promise((resolve) => {
    let stdout: Buffer = Buffer.alloc(0)
    let stderr: Buffer = Buffer.alloc(0)
    let timedOut = false
    let settled = false
    const finish = (run: Pick<NpmRun, 'status' | 'errorCode'>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ...run, stdout: decode(stdout), stderr: decode(stderr), timedOut })
    }
    // 继承 daemon 环境，沿用用户的代理与 npm 配置；参数只有常量，不经 shell。
    const child = spawn(spec.command, spec.args, {
      env: { ...withCompanionNode(process.env, spec.command), ...extraEnv },
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(spec.verbatim ? { windowsVerbatimArguments: true } : {}),
    })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    const append = (current: Buffer, chunk: Buffer): Buffer =>
      current.length >= MAX_OUTPUT_BYTES ? current : Buffer.concat([current, chunk]).subarray(-MAX_OUTPUT_BYTES)
    child.stdout?.on('data', (chunk: Buffer) => { stdout = append(stdout, chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { stderr = append(stderr, chunk) })
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({ status: null, errorCode: error.code ?? 'UNKNOWN' })
    })
    child.on('close', (status) => finish({ status }))
  })
}

function npmPrefix(npm: string): string | undefined {
  const spec = buildNpmCommand(npm, ['prefix', '--global'], process.platform, process.env['ComSpec'] ?? 'cmd.exe')
  try {
    const result = spawnSync(spec.command, spec.args, {
      env: withCompanionNode(process.env, spec.command),
      encoding: 'utf8',
      timeout: PREFIX_TIMEOUT_MS,
      windowsHide: true,
      shell: false,
      ...(spec.verbatim ? { windowsVerbatimArguments: true } : {}),
    })
    return result.status === 0 && typeof result.stdout === 'string' ? parseNpmPrefix(result.stdout) : undefined
  } catch {
    return undefined
  }
}

export function defaultInstallDeps(): InstallDeps {
  return {
    env: defaultEnv(),
    exists: (file) => {
      try {
        fs.accessSync(file, fs.constants.X_OK)
        return true
      } catch {
        return false
      }
    },
    runNpm,
    runScript,
    probe: (params) => probeAgent(params),
  }
}

/**
 * 找到第一个存在的 npm。POSIX 都不存在时用裸名字交给 spawn 按 PATH 兜底；
 * Windows 的裸 npm.cmd 会由 cmd.exe 报成普通失败，候选已覆盖 PATH，直接视为没有 npm。
 */
function resolveNpm(deps: InstallDeps): string | undefined {
  return npmCandidates(deps.env).find((candidate) => deps.exists(candidate)) ?? (deps.env.platform === 'win32' ? undefined : 'npm')
}

/**
 * 用户点击后执行一次 `npm install --global <官方包>@latest --registry=<源>`，
 * 再用 `--version` 确认安装结果。全程不启动会话、不读写 Agent 配置。
 * 没有 npm 时不会自行改用官方脚本，只返回可用的错误码，等用户确认后以 method: 'script' 重新发起。
 */
export async function installAgent(
  params: AgentInstallParams,
  deps: InstallDeps = defaultInstallDeps(),
  prefixOf: (npm: string) => string | undefined = npmPrefix,
): Promise<AgentInstallResult> {
  const scriptable = supportsInstallScript(params.agent, deps.env.platform)
  if (params.method === 'script') {
    if (!scriptable) throw new AgentInstallError('install_unsupported', '此目标不支持用官方脚本安装该 Agent')
    const outcome = classifyScriptRun(await deps.runScript(buildScriptCommand(deps.env), AGENT_INSTALL_TIMEOUT_MS))
    if (!outcome.ok) throw new AgentInstallError(outcome.code, outcome.message, outcome.detail)
    const executable = scriptInstalledExecutable(deps.env)
    // 脚本的安装位置是确定的；只找到别处的旧程序不能算安装成功。
    if (!deps.probe({ agent: params.agent, path: executable }).found) throw unverified()
    return verifyInstalled(params.agent, executable, deps)
  }
  const npm = resolveNpm(deps)
  if (!npm) throw new AgentInstallError(scriptable ? AGENT_INSTALL_SCRIPT_AVAILABLE : 'npm_missing', '目标机未找到 npm，请先安装 Node.js')
  const run = await deps.runNpm(npm, agentInstallArgs(params.agent, params.source), AGENT_INSTALL_TIMEOUT_MS)
  const outcome = classifyInstallRun(run)
  if (!outcome.ok) throw new AgentInstallError(outcome.code, outcome.message, outcome.detail)

  const prefix = prefixOf(npm)
  return verifyInstalled(params.agent, prefix ? installedExecutable(params.agent, prefix, deps.env.platform) : undefined, deps)
}

function unverified(): AgentInstallError {
  return new AgentInstallError('install_unverified', '安装已完成，但未能运行 --version，请手动填写可执行文件路径')
}

function verifyInstalled(agent: AgentInstallParams['agent'], expected: string | undefined, deps: InstallDeps): AgentInstallResult {
  const auto = deps.probe({ agent })
  const installed = expected ? deps.probe({ agent, path: expected }) : undefined
  // 优先返回刚装好的那份，避免 PATH 里还有旧版本时误报版本号。
  const found = installed?.found ? installed : auto.found ? auto : undefined
  if (!found) throw unverified()
  return {
    path: found.path,
    ...(found.version ? { version: found.version } : {}),
    autoResolved: auto.found && (!installed?.found || samePath(auto.path, installed.path, deps.env.platform)),
  }
}

function samePath(a: string, b: string, platform: string): boolean {
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}
