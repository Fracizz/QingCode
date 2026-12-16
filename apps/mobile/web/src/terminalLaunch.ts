// 手机端「在终端中打开 Agent」的请求：新建对话按默认方式改走终端、对话里「在终端中继续」都经这里，
// 由根组件 TerminalLauncher 打开全屏终端页，避免依赖某个页面恰好挂载了项目工具。
import { AGENT_CAPABILITIES, terminalForkTitle } from '@qn/codex-client'
import type { TermAgentLaunch } from '@qn/protocol'
import { createContext } from 'react'
import { create } from 'zustand'
import { mobileChatEnabled, agentConversationMode, type MobileAgentSettings } from './agents'
import type { AgentKind, Project } from './types'

export type MobileTerminalLaunch = Omit<TermAgentLaunch, 'runtime'>

/** startedAt：点击的时刻，新建对话的等待从这里连续计起。 */
export type TerminalLaunchRequest = { desktopId: string; project: Project; launch?: MobileTerminalLaunch; focus?: string; id: number; startedAt?: number }

type LaunchState = {
  request: TerminalLaunchRequest | null
  /** 离开时仍在发送的终端页：保持挂载但不可见，等本次发送核对完再卸载。 */
  background: TerminalLaunchRequest[]
}

export const useTerminalLaunch = create<LaunchState>(() => ({ request: null, background: [] }))

// 每个终端页里正在发送的聊天。发送要读终端画面核对回显，页面卸载会中断投递。
const sending = new Map<number, Set<object>>()

/** 终端聊天上报本页是否有正在进行的发送；后台页的发送全部结束后卸载。 */
export function reportTerminalLaunchSending(id: number, token: object, busy: boolean): void {
  let set = sending.get(id)
  if (busy) {
    if (!set) sending.set(id, set = new Set())
    set.add(token)
    return
  }
  if (!set?.delete(token) || set.size) return
  sending.delete(id)
  const { background } = useTerminalLaunch.getState()
  if (background.some((page) => page.id === id)) {
    useTerminalLaunch.setState({ background: background.filter((page) => page.id !== id) })
  }
}

/** 终端页内的聊天经它上报发送状态；不在终端页（如项目工具）时为 null。 */
export const TerminalLaunchSending = createContext<((token: object, busy: boolean) => void) | null>(null)

/** 同一项目的页面仍在后台发送时，新页面先等它结束：同一台手机对同一终端只能保留一个订阅。 */
export function waitsForBackground(request: TerminalLaunchRequest, background: TerminalLaunchRequest[]): boolean {
  return background.some((page) => page.desktopId === request.desktopId &&
    page.project.targetId === request.project.targetId && page.project.id === request.project.id)
}

let nextId = 0

/** 打开项目终端页；带 launch 时在其中新建该 Agent 的终端。 */
export function launchTerminal(desktopId: string, project: Project, launch?: MobileTerminalLaunch, sourceTitle?: string): void {
  const forkName = launch?.fork && AGENT_CAPABILITIES[launch.kind].terminalForkNameSince ? terminalForkTitle(sourceTitle) : undefined
  useTerminalLaunch.setState({ request: {
    desktopId, project, launch: launch && forkName ? { ...launch, forkName } : launch, id: ++nextId, startedAt: Date.now(),
  } })
}

/** 打开项目终端页并选中已有终端：在终端里运行的会话从对话列表或对话页转到这里。 */
export function focusTerminal(desktopId: string, project: Project, termId: string): void {
  useTerminalLaunch.setState({ request: { desktopId, project, focus: termId, id: ++nextId } })
}

export function closeTerminalLaunch(): void {
  const { request, background } = useTerminalLaunch.getState()
  // 发送尚未核对完时转入后台继续，结束后自动卸载；回到列表不应中断已点发送的消息。
  if (request && sending.get(request.id)?.size) useTerminalLaunch.setState({ request: null, background: [...background, request] })
  else useTerminalLaunch.setState({ request: null })
}

/**
 * 新建对话的入口：terminal 表示在终端打开；fallback 表示电脑设为终端但未开启手机终端，退回对话；
 * unavailable 表示 Agent 只在终端运行（如 Claude），但电脑版本过旧或未开启手机终端，无法新建。
 */
export function newConversationRoute(settings: MobileAgentSettings | null, targetId: string, agent: AgentKind): 'chat' | 'terminal' | 'fallback' | 'unavailable' {
  const chat = mobileChatEnabled(settings, targetId, agent)
  if (agentConversationMode(settings, targetId, agent) !== 'terminal') return chat ? 'chat' : 'unavailable'
  if (settings?.terminalEnabled === false) return chat ? 'fallback' : 'unavailable'
  return 'terminal'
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
 * 上传路径在终端启动目录下时改用相对路径，手机窄屏上草稿和终端回显都短得多。
 * 只给 Agent 终端用：Agent 进程的工作目录固定为启动目录；普通 Shell 可能已 cd 走，仍用绝对路径。
 * 比较时统一分隔符，Windows 盘符路径不区分大小写；不在启动目录下时原样返回。
 */
export function terminalRelativePath(path: string, cwd: string | undefined): string {
  if (!cwd) return path
  const normalize = (value: string) => value.replace(/^\/(?=[A-Za-z]:[\\/])/, '').replace(/\\/g, '/').replace(/\/+$/, '')
  const base = normalize(cwd)
  const full = normalize(path)
  const prefix = `${base}/`
  const windows = /^[A-Za-z]:\//.test(prefix)
  if (!base || !(windows ? full.toLowerCase().startsWith(prefix.toLowerCase()) : full.startsWith(prefix))) return path
  // 分隔符替换不改变长度，按前缀长度从原路径截取，保留目标机原本的分隔符。
  return path.replace(/^\/(?=[A-Za-z]:[\\/])/, '').slice(prefix.length) || path
}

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
