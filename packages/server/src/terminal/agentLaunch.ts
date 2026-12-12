// 终端对话模式：把 term.open 的 agent 参数换成“登录 Shell 里运行官方交互式 CLI”的启动计划。
// 只用官方 CLI 的公开参数启动。普通终端输入由用户发起，Claude 派发输入遵循 docs/agent-adapters.md §2.2。
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  AGENT_CAPABILITIES,
  agentTerminalArgs,
  agentTerminalPresetsSessionId,
  isAgentSessionId,
  normalizeTerminalForkName,
  type AgentKind,
  type ScheduleRuntime,
  type ScheduleAccessMode,
  type TermAgentInfo,
  type TermAgentLaunch,
} from '@qn/protocol'
import { WorkspaceError } from '../workspace/registry'
import { agentConfigEnv, parseAgentConfigDir } from '../agentHost'
import { claudeCandidates, defaultClaudeResolveEnv } from '../claude/resolve'
import { codexCandidates, defaultCodexResolveEnv } from '../codexHost'
import { piCandidates } from '../pi/resolve'
import { claudePermissionMode } from '../schedule/access'
import { compareVersions } from '../workspace/agents/updatesLogic'

const KINDS: readonly AgentKind[] = ['codex', 'claude', 'pi']
const RUNTIME_KEYS = ['codexPath', 'codexHome', 'claudePath', 'claudeConfigDir', 'piPath'] as const
const MAX_RUNTIME_VALUE = 4096

function paramsError(message: string): WorkspaceError {
  return new WorkspaceError('params', message)
}

/** 校验客户端传来的 agent 参数；路径类字段只做形状检查，存在性由 Shell 运行时报告。 */
export function parseAgentLaunch(value: unknown, platform: NodeJS.Platform = process.platform): TermAgentLaunch {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw paramsError('agent 必须是对象')
  const raw = value as Record<string, unknown>
  if (!KINDS.includes(raw.kind as AgentKind)) throw paramsError('agent.kind 只能是 codex、claude 或 pi')
  const kind = raw.kind as AgentKind
  const launch: TermAgentLaunch = { kind }
  if (raw.runtime !== undefined) {
    if (typeof raw.runtime !== 'object' || raw.runtime === null || Array.isArray(raw.runtime)) {
      throw paramsError('agent.runtime 必须是对象')
    }
    const runtime: ScheduleRuntime = {}
    for (const key of RUNTIME_KEYS) {
      const item = (raw.runtime as Record<string, unknown>)[key]
      if (item === undefined) continue
      if (typeof item !== 'string' || item.length > MAX_RUNTIME_VALUE || item.includes('\0')) {
        throw paramsError(`agent.runtime.${key} 必须是字符串`)
      }
      if (item.trim()) runtime[key] = item.trim()
    }
    try {
      if (runtime.codexHome !== undefined) parseAgentConfigDir(runtime.codexHome, 'codexHome', platform)
      if (runtime.claudeConfigDir !== undefined) parseAgentConfigDir(runtime.claudeConfigDir, 'claudeConfigDir', platform)
    } catch (err) {
      throw paramsError(err instanceof Error ? err.message : String(err))
    }
    launch.runtime = runtime
  }
  if (raw.from !== undefined) {
    if (!isAgentSessionId(raw.from)) throw paramsError('agent.from 不是合法的会话 id')
    launch.from = raw.from
  }
  if (raw.fork !== undefined) {
    if (typeof raw.fork !== 'boolean') throw paramsError('agent.fork 必须是布尔值')
    if (raw.fork && !launch.from) throw paramsError('agent.fork 需要同时提供 agent.from')
    launch.fork = raw.fork
  }
  if (launch.fork) {
    const name = normalizeTerminalForkName(raw.forkName)
    if (name) launch.forkName = name
  }
  return launch
}

/** POSIX Shell 单引号转义；fish、bash、zsh 都接受 '\'' 写法。 */
export function quotePosix(value: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

/** PowerShell 单引号字面量：内部单引号加倍，不做变量展开。 */
export function quotePowerShell(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

export interface AgentLaunchDeps {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  /** 目标机上的可执行文件；找不到时返回 null，交给登录 Shell 按 PATH 查找 */
  resolveExecutable(kind: AgentKind, runtime: ScheduleRuntime): string | null
  newSessionId(): string
  /** 默认 Shell（POSIX 为 $SHELL，Windows 不用） */
  defaultShell: string
}

export interface AgentLaunchPlan {
  shell: string
  args: string[]
  /** 叠加到终端环境上的变量 */
  env: Record<string, string>
  info: TermAgentInfo
}

const CLAUDE_PARENT_ENV = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_AGENT_SDK_VERSION']

function windowsPowerShell(env: NodeJS.ProcessEnv): string {
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows'
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** 追加到 CLI 的参数与环境，如 Claude 状态 Hook 的 `--settings`（见 claudeHookServer.ts）。 */
export type AgentLaunchExtras = {
  args: string[]
  env: Record<string, string>
  /** 官方 CLI 退出后运行。终端详情会公开命令行，只能经环境变量传递凭据。 */
  onExit?: { argv: [string, ...string[]]; env?: Record<string, string> }
  /** 普通 Claude 终端在返回 Shell 之前使聊天输入失效。 */
  markClaudeExit?: boolean
  claudeWorker?: { model: string | null; effort: string | null; access?: ScheduleAccessMode; title?: string }
}

const FORK_NAME_ENV = 'QINGCODE_TERMINAL_FORK_NAME'

export function planAgentLaunch(launch: TermAgentLaunch, deps: AgentLaunchDeps, extras?: AgentLaunchExtras, version?: string): AgentLaunchPlan {
  const { kind, from, fork } = launch
  const runtime = launch.runtime ?? {}
  const sessionId = agentTerminalPresetsSessionId(kind, launch) ? (from && !fork ? from : deps.newSessionId()) : undefined
  const executable = deps.resolveExecutable(kind, runtime) ?? kind
  const cliArgs = [...(extras?.args ?? []), ...agentTerminalArgs(kind, { sessionId: from && !fork ? undefined : sessionId, from, fork })]

  const worker = extras?.claudeWorker
  if (worker) {
    for (const [flag, value] of [['--model', worker.model], ['--effort', worker.effort]] as const) {
      if (!value) continue
      if (value.startsWith('-') || /[\x00-\x1f]/.test(value) ||
          (deps.platform === 'win32' && (value.includes('"') ||
            ((executable === kind || /\.(cmd|bat)$/i.test(executable)) && /[%!^&|<>()]/.test(value))))) {
        throw paramsError(`${flag} 参数无效`)
      }
      cliArgs.push(flag, value)
    }
    cliArgs.push('--permission-mode', claudePermissionMode(worker.access ?? 'default'))
  }

  const configEnv: Record<string, string> = {}
  if (kind === 'claude' && runtime.claudeConfigDir) {
    Object.assign(configEnv, agentConfigEnv({}, 'CLAUDE_CONFIG_DIR', runtime.claudeConfigDir, deps.platform))
  }
  if (kind === 'codex' && runtime.codexHome) {
    Object.assign(configEnv, agentConfigEnv({}, 'CODEX_HOME', runtime.codexHome, deps.platform))
  }
  // pi 默认要等终端应答 OSC 7501 查询才自报状态；Windows ConPTY 会丢弃输入里的 OSC 应答，
  // 用 pi 官方的进程级开关直接开启自报（只作用于本进程，不改用户配置）。
  if (kind === 'pi') configEnv.PI_PROGRAM_STATUS = '1'
  if (extras) Object.assign(configEnv, extras.env)
  const since = AGENT_CAPABILITIES[kind].terminalForkNameSince
  const supportsName = version && since && (compareVersions(version, since) ?? -1) >= 0
  let forkName = from && fork && supportsName ? normalizeTerminalForkName(launch.forkName) : undefined
  if (worker?.title && supportsName) forkName = normalizeTerminalForkName(worker.title)
  if (forkName && deps.platform === 'win32') {
    // Windows PowerShell 把参数转为原生命令行；批处理包装还会再经过 cmd 解析。
    const unsafe = /\.(cmd|bat)$/i.test(executable) ? /["%!^&|<>()]/g : /"/g
    forkName = forkName.replace(unsafe, (char) => String.fromCharCode(char.charCodeAt(0) + 0xfee0))
  }
  // 名称来自对话标题，交给 Shell 以数据展开，不能嵌入启动脚本。
  if (forkName) configEnv[FORK_NAME_ENV] = forkName
  const info: TermAgentInfo = {
    kind,
    ...(sessionId ? { sessionId } : {}),
    ...(from ? { from } : {}),
    ...(fork ? { fork: true } : {}),
    ...(fork && forkName ? { forkName } : {}),
  }

  const onExit = extras?.onExit
  const clearEnv = onExit ? [...new Set([...Object.keys(extras?.env ?? {}), ...Object.keys(onExit.env ?? {})])]
    .filter((name) => /^(?:QN_|QINGCODE_|ELECTRON_RUN_AS_NODE$)/.test(name)) : []

  if (deps.platform === 'win32') {
    // ConPTY 后端会给每个参数加引号，.cmd 包装经 cmd /c 转义不可靠；交给 PowerShell 的 & 调用，退出后保留 Shell。
    const nameArg = !forkName ? '' : kind === 'claude' ? ` ('--name=' + $env:${FORK_NAME_ENV})` : ` '--name' $env:${FORK_NAME_ENV}`
    let command = `& ${[executable, ...cliArgs].map(quotePowerShell).join(' ')}${nameArg}`
    if (extras?.markClaudeExit) command += "; [Console]::Write(([char]27).ToString() + ']777;qn-claude-exit' + [char]7)"
    if (onExit) {
      const env = Object.entries(onExit.env ?? {}).map(([name, value]) => `$env:${name} = ${quotePowerShell(value)}; `).join('')
      const cleanup = clearEnv.map((name) => `Remove-Item -LiteralPath 'Env:${name}' -ErrorAction SilentlyContinue`).join('; ')
      command = `try { ${command} } finally { try { ${env}& ${onExit.argv.map(quotePowerShell).join(' ')} *> $null } finally { ${cleanup} } }`
    }
    if (worker) {
      const clear = CLAUDE_PARENT_ENV.map((name) => `Remove-Item -LiteralPath 'Env:${name}' -ErrorAction SilentlyContinue`).join('; ')
      command = `${clear}; ${command}`
    }
    return { shell: windowsPowerShell(deps.env), args: ['-NoLogo', ...(worker ? [] : ['-NoExit']), '-Command', command], env: configEnv, info }
  }
  // 登录 Shell 加载用户 PATH（nvm 等），CLI 退出后 exec 回到交互式 Shell。
  const shell = deps.defaultShell
  const nameArg = !forkName ? '' : kind === 'claude' ? ` --name="$${FORK_NAME_ENV}"` : ` --name "$${FORK_NAME_ENV}"`
  const release = onExit ? `env ${[...Object.entries(onExit.env ?? {}).map(([name, value]) => `${name}=${value}`),
    ...onExit.argv].map(quotePosix).join(' ')} >/dev/null 2>&1; ` : ''
  const clear = clearEnv.length ? `env ${clearEnv.map((name) => `-u ${name}`).join(' ')} ` : ''
  const call = `${[executable, ...cliArgs].map(quotePosix).join(' ')}${nameArg}`
  const mark = extras?.markClaudeExit ? "printf '\\033]777;qn-claude-exit\\007'; " : ''
  const line = worker
    ? `exec env ${CLAUDE_PARENT_ENV.map((name) => `-u ${name}`).join(' ')} ${call}`
    : `${call}; ${mark}${release}exec ${clear}${quotePosix(shell)} -l`
  return { shell, args: ['-l', '-c', line], env: configEnv, info }
}

function isFile(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK)
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

/** 按各 Agent 现有的候选顺序找可执行文件；JSON 数组形式的测试钩子不用于终端。 */
export function resolveAgentExecutable(kind: AgentKind, runtime: ScheduleRuntime, exists: (file: string) => boolean = isFile): string | null {
  const explicit = kind === 'codex' ? runtime.codexPath : kind === 'claude' ? runtime.claudePath : runtime.piPath
  if (explicit?.startsWith('[')) return null
  // 用户显式指定的路径原样使用，不存在时由 Shell 报告，便于用户看到原因。
  if (explicit) return explicit
  const candidates = kind === 'codex'
    ? codexCandidates(undefined, defaultCodexResolveEnv())
    : kind === 'claude'
      ? claudeCandidates(undefined, defaultClaudeResolveEnv())
      : piCandidates(undefined)
  return candidates.find(exists) ?? null
}

export function defaultAgentLaunchDeps(env: NodeJS.ProcessEnv, defaultShell: string): AgentLaunchDeps {
  return {
    platform: process.platform,
    env,
    resolveExecutable: (kind, runtime) => resolveAgentExecutable(kind, runtime),
    newSessionId: () => randomUUID(),
    defaultShell,
  }
}
