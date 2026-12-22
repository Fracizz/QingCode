import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AGENT_INSTALL_TIMEOUT_MS, agentInstallArgs } from '@qn/protocol'
import type { AgentInstallParams, AgentInstallResult } from '@qn/protocol'
import {
  buildNpmCommand,
  classifyInstallRun,
  installedExecutable,
  npmCandidates,
  parseNpmPrefix,
  type InstallEnv,
  type NpmRun,
} from './installLogic'
import { withCompanionNode } from '../../nodePath'
import { probeAgent } from './probe'

const MAX_OUTPUT_BYTES = 256 * 1024
const PREFIX_TIMEOUT_MS = 15_000

/** 安装失败带固定错误码；detail 是裁剪后的 npm 错误行，只回给发起安装的客户端。 */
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
  }
}

export function runNpm(npm: string, args: readonly string[], timeoutMs: number): Promise<NpmRun> {
  const spec = buildNpmCommand(npm, args, process.platform, process.env['ComSpec'] ?? 'cmd.exe')
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const finish = (run: NpmRun): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(run)
    }
    // 继承 daemon 环境，沿用用户的代理与 npm 配置；参数只有常量，不经 shell。
    const child = spawn(spec.command, spec.args, {
      env: withCompanionNode(process.env, spec.command),
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(spec.verbatim ? { windowsVerbatimArguments: true } : {}),
    })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    const append = (current: string, chunk: Buffer): string =>
      current.length >= MAX_OUTPUT_BYTES ? current : (current + chunk.toString('utf8')).slice(-MAX_OUTPUT_BYTES)
    child.stdout?.on('data', (chunk: Buffer) => { stdout = append(stdout, chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { stderr = append(stderr, chunk) })
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({ status: null, stdout, stderr, errorCode: error.code ?? 'UNKNOWN', timedOut })
    })
    child.on('close', (status) => finish({ status, stdout, stderr, timedOut }))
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
    probe: (params) => probeAgent(params),
  }
}

/** 找到第一个存在的 npm；都不存在时用裸名字交给 spawn 按 PATH 兜底。 */
function resolveNpm(deps: InstallDeps): string {
  const name = deps.env.platform === 'win32' ? 'npm.cmd' : 'npm'
  return npmCandidates(deps.env).find((candidate) => deps.exists(candidate)) ?? name
}

/**
 * 用户点击后执行一次 `npm install --global <官方包>@latest --registry=<源>`，
 * 再用 `--version` 确认安装结果。全程不启动会话、不读写 Agent 配置。
 */
export async function installAgent(
  params: AgentInstallParams,
  deps: InstallDeps = defaultInstallDeps(),
  prefixOf: (npm: string) => string | undefined = npmPrefix,
): Promise<AgentInstallResult> {
  const npm = resolveNpm(deps)
  const run = await deps.runNpm(npm, agentInstallArgs(params.agent, params.source), AGENT_INSTALL_TIMEOUT_MS)
  const outcome = classifyInstallRun(run)
  if (!outcome.ok) throw new AgentInstallError(outcome.code, outcome.message, outcome.detail)

  const auto = deps.probe({ agent: params.agent })
  const prefix = prefixOf(npm)
  const expected = prefix ? installedExecutable(params.agent, prefix, deps.env.platform) : undefined
  const installed = expected ? deps.probe({ agent: params.agent, path: expected }) : undefined
  // 优先返回刚装好的那份，避免 PATH 里还有旧版本时误报版本号。
  const found = installed?.found ? installed : auto.found ? auto : undefined
  if (!found) throw new AgentInstallError('install_unverified', '安装已完成，但未能运行 --version，请手动填写可执行文件路径')
  return {
    path: found.path,
    ...(found.version ? { version: found.version } : {}),
    autoResolved: auto.found && (!installed?.found || samePath(auto.path, installed.path, deps.env.platform)),
  }
}

function samePath(a: string, b: string, platform: string): boolean {
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}
