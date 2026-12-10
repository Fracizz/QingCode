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
  /** agent.update 可以直接执行该升级时为 true；brew/unknown 或不支持时缺省 */
  runnable?: boolean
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

/** 用户确认后由目标机执行官方升级命令（RPC `agent.update`），命令全部来自常量白名单。 */
export type AgentUpdateParams = AgentUpdatesParams & { agent: AgentKind }

export type AgentUpdateResult = {
  /** 以升级后重新读到的版本判定：达到 latest（latest 未知时高于升级前）即成功，不看退出码 */
  ok: boolean
  /** 实际执行的完整命令文本（与确认框展示一致） */
  command: string
  before?: string
  after?: string
  latest?: string
  /** 失败时命令输出的末尾（≤4 KiB，去掉 ANSI 控制序列），只返回给发起方，不写日志 */
  output?: string
}

/** 升级最长等待时间；另有 3 分钟无输出即终止的限制（在服务端实现）。 */
export const AGENT_UPDATE_TIMEOUT_MS = 10 * 60 * 1000
