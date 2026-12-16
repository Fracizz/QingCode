import type { AgentAuthStatus } from '@qn/codex-client'
import type { AgentKind } from '@qn/protocol'

// 首次使用引导「准备 AI 助手」一步的纯逻辑：只依据 --version 探测结果与官方接口返回的认证状态判断，不读取凭据。

export type FirstRunAgentCheck = {
  /** undefined 表示尚未检测完成 */
  found?: boolean
  version?: string
  /** 检测失败原因（连接断开、目标服务过旧等），与「未安装」区分 */
  error?: string
  auth?: AgentAuthStatus
}

const AUTHENTICATED: ReadonlySet<AgentAuthStatus> = new Set(['loggedIn', 'apiKey', 'configured', 'notRequired'])

/**
 * 能直接开始对话：已安装，且认证已确认。
 * pi 的认证跟随提供方，首次使用时还不知道提供方，安装即视为可用，由官方程序在对话中提示配置。
 */
export function firstRunAgentUsable(agent: AgentKind, check: FirstRunAgentCheck | undefined): boolean {
  if (check?.found !== true) return false
  if (agent === 'pi') return true
  return check.auth !== undefined && AUTHENTICATED.has(check.auth)
}

/** 已安装但认证明确缺失，界面要展示登录命令。认证状态未知时不催促用户登录。 */
export function firstRunAgentNeedsLogin(agent: AgentKind, check: FirstRunAgentCheck | undefined): boolean {
  return agent !== 'pi' && check?.found === true && check.auth === 'required'
}

/** 已安装，但官方程序没有给出明确的登录状态。要告诉用户仍可直接开始，否则这一步只剩跳过。 */
export function firstRunAgentAuthUnknown(agent: AgentKind, check: FirstRunAgentCheck | undefined): boolean {
  return agent !== 'pi' && check?.found === true && !firstRunAgentUsable(agent, check) && !firstRunAgentNeedsLogin(agent, check)
}

/** 默认 Agent：用户点选过且仍可用就保留，否则取第一个可用的。 */
export function firstRunDefaultAgent(
  agents: readonly AgentKind[],
  checks: Partial<Record<AgentKind, FirstRunAgentCheck>>,
  chosen?: AgentKind,
): AgentKind | undefined {
  if (chosen && firstRunAgentUsable(chosen, checks[chosen])) return chosen
  return agents.find((agent) => firstRunAgentUsable(agent, checks[agent]))
}
