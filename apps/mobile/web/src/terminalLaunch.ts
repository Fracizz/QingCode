// 手机端「在终端中打开 Agent」的请求：新建对话按默认方式改走终端、对话里「在终端中继续」都经这里，
// 由根组件 TerminalLauncher 打开全屏终端页，避免依赖某个页面恰好挂载了项目工具。
import { AGENT_CAPABILITIES } from '@qn/codex-client'
import { create } from 'zustand'
import { agentConversationMode, type MobileAgentSettings } from './agents'
import type { AgentKind, Project } from './types'

export type MobileTerminalLaunch = { kind: AgentKind; from?: string; fork?: boolean }

type LaunchState = {
  request: { desktopId: string; project: Project; launch?: MobileTerminalLaunch; focus?: string; id: number } | null
}

export const useTerminalLaunch = create<LaunchState>(() => ({ request: null }))

let nextId = 0

/** 打开项目终端页；带 launch 时在其中新建该 Agent 的终端。 */
export function launchTerminal(desktopId: string, project: Project, launch?: MobileTerminalLaunch): void {
  useTerminalLaunch.setState({ request: { desktopId, project, launch, id: ++nextId } })
}

/** 打开项目终端页并选中已有终端：在终端里运行的会话从对话列表或对话页转到这里。 */
export function focusTerminal(desktopId: string, project: Project, termId: string): void {
  useTerminalLaunch.setState({ request: { desktopId, project, focus: termId, id: ++nextId } })
}

export function closeTerminalLaunch(): void {
  useTerminalLaunch.setState({ request: null })
}

/** 新建对话的入口：terminal 表示在终端打开；fallback 表示电脑设为终端但未开启手机终端，退回对话。 */
export function newConversationRoute(settings: MobileAgentSettings | null, targetId: string, agent: AgentKind): 'chat' | 'terminal' | 'fallback' {
  if (agentConversationMode(settings, targetId, agent) !== 'terminal') return 'chat'
  return settings?.terminalEnabled === false ? 'fallback' : 'terminal'
}

/**
 * 对话 → 终端：电脑网关支持 Agent 终端且该 Agent 能在终端运行；分出新会话时还需可分支。
 * 终端因空闲休眠结束的会话按原 id 续接，不分支。
 */
export function canContinueInTerminal(settings: MobileAgentSettings | null, agent: AgentKind, fork = true): boolean {
  return !!settings?.agentTerminals && settings.terminalEnabled !== false
    && AGENT_CAPABILITIES[agent].terminalMode && (!fork || AGENT_CAPABILITIES[agent].fork)
}

/** 网关单个上传上限，与电脑端 MOBILE_UPLOAD_BYTES 一致。 */
export const MOBILE_TERMINAL_UPLOAD_BYTES = 700 * 1024

const POSIX_UNSAFE = /[ "'`$;&|<>(){}[\]*?!#\\]/
const WINDOWS_UNSAFE = /[ "'`$;&|<>(){}[\]*?!#^%]/

/**
 * 上传后填入草稿的路径：按终端类型转义，Codex 按 shlex 拆参数、Claude 剥一层引号都能还原。
 * 含控制字符或 Windows 下含双引号时返回 null，由调用方提示。
 */
export function terminalPastePath(path: string, backend: string | undefined): string | null {
  if (!path || [...path].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) return null
  const windows = backend === 'conpty'
  if (!(windows ? WINDOWS_UNSAFE : POSIX_UNSAFE).test(path)) return path
  if (windows) return path.includes('"') ? null : `"${path}"`
  return path.replace(/[^a-zA-Z0-9_./@:\-\u0080-￿]/g, (char) => `\\${char}`)
}
