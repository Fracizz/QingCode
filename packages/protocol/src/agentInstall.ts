import type { AgentKind } from './messages'

/**
 * 用户在设置里主动点击后，用目标机上的 npm 安装官方发布的 Agent CLI。
 * 只装官方 npm 包、不改包内容、不打包分发二进制；登录仍由用户在官方程序里完成（合规 §7、R5）。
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

export type AgentInstallParams = { agent: AgentKind; source: AgentInstallSource }

export type AgentInstallResult = {
  /** 安装后找到的可执行文件 */
  path: string
  version?: string
  /** 留空路径时目标机能否自动解析到；不能时客户端应保存 path */
  autoResolved: boolean
}
