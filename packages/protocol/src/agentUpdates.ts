import type { AgentKind } from './messages'
import type { AgentInstallSource } from './agentInstall'

/**
 * Agent CLI 新版本提示（RPC `agent.updates`）。
 * 只做 `--version` 与 npm registry 查询，不启动会话、不自动升级（合规 §7、R5、R9）。
 */
export type AgentUpdateMethod = 'npm' | 'native' | 'brew' | 'unknown'

export type AgentUpdateInfo = {
  agent: AgentKind
  /** 已安装版本；未安装或读不到时缺省 */
  installed?: string
  /** 最新版本；查询失败时缺省 */
  latest?: string
  updateAvailable: boolean
  method: AgentUpdateMethod
  /** 供界面展示/复制的升级命令；method 为 npm 时前端改走现有 agent.install */
  command?: string
  /** 最新版本查询失败的简短原因（不含路径与凭据） */
  error?: string
}

export type AgentUpdatesResult = {
  /** 最近一次联网查询时间（毫秒时间戳）；整体来自缓存时也是当时的查询时间 */
  checkedAt: number
  agents: AgentUpdateInfo[]
}

/** 与 agent.authStatus / codex.open 相同的 runtime 字段，决定检查哪份已安装程序。 */
export type AgentUpdatesParams = {
  /** 决定查询哪个 npm registry，默认 official */
  source?: AgentInstallSource
  codexPath?: string
  claudePath?: string
  piPath?: string
}

/** 联网查询缓存：成功 24 小时，失败 1 小时，避免每次连接都重试。 */
export const AGENT_UPDATES_CACHE_MS = 24 * 60 * 60 * 1000
export const AGENT_UPDATES_FAILURE_CACHE_MS = 60 * 60 * 1000
