import type { AgentKind } from './messages'

/**
 * 用户在设置里主动点击后，用目标机上的 npm 安装官方发布的 Agent CLI。
 * Windows 目标没有 npm 时，Codex 可在用户再次确认后改用 OpenAI 官方安装脚本。
 * 只装官方发布的程序、不改包内容、不打包分发二进制；登录仍由用户在官方程序里完成（合规 §7、R5）。
 */
export type AgentInstallSource = 'official' | 'china'

export const AGENT_INSTALL_SOURCES: readonly AgentInstallSource[] = ['official', 'china']

/** The mirror uses npmmirror. Its source ID is part of the stored settings and RPC contract. */
export const AGENT_INSTALL_REGISTRIES: Readonly<Record<AgentInstallSource, string>> = {
  official: 'https://registry.npmjs.org/',
  china: 'https://registry.npmmirror.com/',
}

/** 各 Agent 官方 npm 包名。 */
export const AGENT_INSTALL_PACKAGES: Readonly<Record<AgentKind, string>> = {
  codex: '@openai/codex',
  claude: '@anthropic-ai/claude-code',
  pi: '@earendil-works/pi-coding-agent',
}

/** 安装最长等待时间；网络慢时 npm 下载原生二进制可能需要数分钟。 */
export const AGENT_INSTALL_TIMEOUT_MS = 10 * 60 * 1000

export function isAgentInstallSource(value: unknown): value is AgentInstallSource {
  return value === 'official' || value === 'china'
}

/** npm 参数全部来自常量表，不接受用户输入，便于在 Windows cmd.exe 下安全拼接。 */
export function agentInstallArgs(agent: AgentKind, source: AgentInstallSource): string[] {
  return ['install', '--global', `${AGENT_INSTALL_PACKAGES[agent]}@latest`, `--registry=${AGENT_INSTALL_REGISTRIES[source]}`]
}

/** 界面确认框展示的完整命令，和实际执行的参数一致。 */
export function agentInstallCommandText(agent: AgentKind, source: AgentInstallSource): string {
  return ['npm', ...agentInstallArgs(agent, source)].join(' ')
}

/** script 只用于 Windows 上的 Codex；缺省为 npm。 */
export type AgentInstallMethod = 'npm' | 'script'

/**
 * 目标机没有 npm、但可以改用官方脚本时的错误码。文案与 npm_missing 相同，旧客户端照常提示安装 Node.js；
 * 新客户端据此展示脚本命令，由用户再次确认。只有支持 script 的目标服务才会返回它。
 */
export const AGENT_INSTALL_SCRIPT_AVAILABLE = 'npm_missing_script_available'

/** 参数全部是常量。脚本地址见 https://github.com/openai/codex#installing-and-running-codex-cli */
export const CODEX_WINDOWS_SCRIPT_ARGS: readonly string[] = [
  '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
  'irm https://chatgpt.com/codex/install.ps1 | iex',
]

/** 确认框展示的脚本命令，和实际执行的参数一致。 */
export function codexWindowsScriptCommandText(): string {
  return ['powershell', ...CODEX_WINDOWS_SCRIPT_ARGS.map((arg) => arg.includes(' ') ? `"${arg}"` : arg)].join(' ')
}

export type AgentInstallParams = { agent: AgentKind; source: AgentInstallSource; method?: AgentInstallMethod }

export type AgentInstallResult = {
  /** 安装后找到的可执行文件 */
  path: string
  version?: string
  /** 留空路径时目标机能否自动解析到；不能时客户端应保存 path */
  autoResolved: boolean
}
