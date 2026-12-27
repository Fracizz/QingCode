// 手机端「在终端中打开 Agent」的请求：新建对话按默认方式改走终端、对话里「在终端中继续」都经这里，
// 由根组件 TerminalLauncher 打开全屏终端页，避免依赖某个页面恰好挂载了项目工具。
import { AGENT_CAPABILITIES, terminalForkTitle } from '@qn/codex-client'
import type { TermAgentLaunch, TermOpenResult } from '@qn/protocol'
import { createContext } from 'react'
import { create } from 'zustand'
import { enabledAgents, mobileChatEnabled, agentConversationMode, type MobileAgentSettings } from './agents'
import { projectRpc } from './projectApi'
import { useApp, type AppState } from './store'
import type { AgentKind, Project } from './types'

export type MobileTerminalLaunch = Omit<TermAgentLaunch, 'runtime'>

/** startedAt：点击的时刻，新建对话的等待从这里连续计起。 */
export type TerminalLaunchRequest = {
  desktopId: string
  project: Project
  launch?: MobileTerminalLaunch
  focus?: string
  id: number
  startedAt?: number
  opening?: Promise<TermOpenResult>
}

type LaunchState = {
  request: TerminalLaunchRequest | null
  /** 离开时仍在发送的终端页：保持挂载但不可见，等本次发送核对完再卸载。 */
  background: TerminalLaunchRequest[]
}

export const useTerminalLaunch = create<LaunchState>(() => ({ request: null, background: [] }))

// 每页只挂载一个 TerminalScreen。记录实际发送的终端，页内切换后它可能与首次打开的终端不同。
export type SendingTerminal = { termId: string; sessionId: string; kind?: AgentKind }
const sending = new Map<number, SendingTerminal>()

export function reportTerminalLaunchSending(id: number, token: SendingTerminal, busy: boolean): void {
  if (busy) {
    sending.set(id, token)
    return
  }
  if (sending.get(id) !== token) return
  sending.delete(id)
  const { background } = useTerminalLaunch.getState()
  if (background.some((page) => page.id === id)) {
    useTerminalLaunch.setState({ background: background.filter((page) => page.id !== id) })
  }
}

export const TerminalLaunchSending = createContext<((token: SendingTerminal, busy: boolean) => void) | null>(null)

export function backgroundTerminal(pages: TerminalLaunchRequest[], desktopId: string, project: Project, termId?: string, launch?: MobileTerminalLaunch) {
  return pages.find((page) => {
    if (page.desktopId !== desktopId || page.project.targetId !== project.targetId ||
        page.project.id !== project.id || page.project.path !== project.path) return false
    if (termId) return page.focus === termId
    // 普通 Claude 历史行按会话 ID 续接，刚发送的占位行则按终端 ID 打开。
    const active = sending.get(page.id)
    return !!launch?.from && !launch.fork && active?.kind === launch.kind && active.sessionId === launch.from
  })
}

export function opensNewSession(launch?: MobileTerminalLaunch): boolean {
  return !!launch && (!launch.from || !!launch.fork)
}

export function openProjectTerminal(desktopId: string | null, project: Project, agent?: MobileTerminalLaunch) {
  // 手机只传会话和上次确认的模型与强度，程序路径与配置目录由电脑补齐。
  const launch = agent?.kind === 'claude' && !agent.from && desktopId
    ? { ...agent, ...useApp.getState().terminalLaunchModel(desktopId, project.targetId) } : agent
  return projectRpc<TermOpenResult>(project, 'mobile.term.open', { cols: 80, rows: 20, ...(launch ? { agent: launch } : {}) }, desktopId)
}

let nextId = 0

/** 打开项目终端页；带 launch 时在其中新建该 Agent 的终端。 */
export function launchTerminal(desktopId: string, project: Project, launch?: MobileTerminalLaunch, sourceTitle?: string): void {
  const forkName = launch?.fork && AGENT_CAPABILITIES[launch.kind].terminalForkNameSince ? terminalForkTitle(sourceTitle) : undefined
  const request: TerminalLaunchRequest = {
    desktopId, project, launch: launch && forkName ? { ...launch, forkName } : launch, id: ++nextId, startedAt: Date.now(),
  }
  const app = useApp.getState()
  // 在点击时就发起创建，与加载终端模块和挂载页面并行。续接仍先查列表，避免重复启动。
  if (opensNewSession(launch) && app.activeId === desktopId && app.eventsConnected && app.targetStates[project.targetId]?.state === 'ready') {
    request.opening = openProjectTerminal(desktopId, project, request.launch)
    // 页面可能尚未加载或用户已返回。保留原 Promise，让终端页处理错误与手动重试。
    void request.opening.catch(() => undefined)
  }
  showTerminal(request)
}

function showTerminal(next: TerminalLaunchRequest | null) {
  const { request, background } = useTerminalLaunch.getState()
  const active = request && sending.get(request.id)
  // 使用原页面的 key，保留控制器、草稿和订阅。重新挂载时也只接回，不重复执行新建。
  const pages = request && active
    ? [...background, { desktopId: request.desktopId, project: request.project, id: request.id, focus: active.termId }]
    : background
  const restored = next && backgroundTerminal(pages, next.desktopId, next.project, next.focus, next.launch)
  useTerminalLaunch.setState(restored
    ? { request: restored, background: pages.filter((page) => page !== restored) }
    : { request: next, background: pages })
}

export function focusTerminal(desktopId: string, project: Project, termId: string): void {
  showTerminal({ desktopId, project, focus: termId, id: ++nextId })
}

export function closeTerminalLaunch(): void {
  showTerminal(null)
}

/**
 * 新建对话的入口：terminal 表示在终端打开；fallback 表示电脑设为终端但未开启手机终端，退回对话；
 * unavailable 表示 Agent 只在终端运行（如 Claude），但电脑版本过旧或未开启手机终端，无法新建。
 */
export function newConversationRoute(settings: MobileAgentSettings | null, targetId: string, agent: AgentKind, connected = true): 'chat' | 'terminal' | 'fallback' | 'unavailable' {
  const chat = mobileChatEnabled(settings, targetId, agent)
  // 离线只能在本机保存普通对话草稿。
  if (!connected || agentConversationMode(settings, targetId, agent) !== 'terminal') return chat ? 'chat' : 'unavailable'
  if (settings?.terminalEnabled === false) return chat ? 'fallback' : 'unavailable'
  return 'terminal'
}

export function singleConversationAgent(
  { agentSettings, eventsConnected, legacyAgentSettings }: Pick<AppState, 'agentSettings' | 'eventsConnected' | 'legacyAgentSettings'>,
  targetId: string,
): AgentKind | undefined {
  // 未读到设置时的 Codex 占位不能当作唯一选项，已确认的旧网关除外。
  if (!agentSettings && !(eventsConnected && legacyAgentSettings)) return
  const choices = enabledAgents(agentSettings, targetId).filter((agent) =>
    newConversationRoute(agentSettings, targetId, agent, eventsConnected) !== 'unavailable')
  return choices.length === 1 ? choices[0] : undefined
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
