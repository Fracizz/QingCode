import type { AgentKind } from './messages'
import type { ScheduleRuntime } from './schedule'

/**
 * 对话默认入口：chat 经结构化协议驱动 Agent；terminal 在 daemon 托管的终端里运行用户自己的官方交互式 CLI。
 * 终端模式只负责按官方参数启动 CLI，之后的全部输入都由用户在终端里发起（docs/agent-adapters.md §2.4）。
 */
export type AgentConversationMode = 'chat' | 'terminal'
export const AGENT_CONVERSATION_MODES: readonly AgentConversationMode[] = ['chat', 'terminal']

export function isAgentConversationMode(value: unknown): value is AgentConversationMode {
  return value === 'chat' || value === 'terminal'
}

/** 未设置时各 Agent 的默认入口：Claude 默认在终端里运行官方 CLI，其余默认对话。设置里只保存与默认不同的值。 */
export const DEFAULT_AGENT_CONVERSATION_MODES: Readonly<Record<AgentKind, AgentConversationMode>> = {
  codex: 'chat', claude: 'terminal', pi: 'chat',
}

/** 保存值合法时用保存值，否则回到该 Agent 的默认入口。 */
export function agentConversationMode(agent: AgentKind, stored: unknown): AgentConversationMode {
  return isAgentConversationMode(stored) ? stored : DEFAULT_AGENT_CONVERSATION_MODES[agent]
}

/** term.open 的 agent 参数：由 server 解析可执行文件并拼装启动命令，客户端不拼命令行。 */
export type TermAgentLaunch = {
  kind: AgentKind
  /** 从「新对话」进入终端聊天，用于首条消息前展示入口。普通终端和续接不设置。 */
  newChat?: true
  /** 与 codex.open 同形的目标机路径与配置目录 */
  runtime?: ScheduleRuntime
  /** 接续的原会话 id */
  from?: string
  /** 为 true 时从原会话分出新会话，避免终端与对话进程同时写同一个会话 */
  fork?: boolean
  /** 创建分支时通过官方 CLI 写入的新会话名称 */
  forkName?: string
  /** 仅 Claude 分支：只继承到这条消息（含）为止的历史，值为会话记录里的消息 UUID。缺省时继承全部已保存的历史 */
  forkAt?: string
  /** 仅 Claude 新建会话：沿用新对话的模型偏好，经官方 `--model` 只作用于本次会话 */
  model?: string
  /** 仅 Claude：新建会话沿用新对话的思考强度偏好，分支由 daemon 填入来源会话的当前档位，经官方 `--effort` 只作用于本次会话 */
  effort?: string
}

/** Claude 交互式 CLI `--effort` 接受的档位。 */
export const TERMINAL_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']

/** 终端信息里的 Agent 元数据，供电脑和手机识别、接管与转回对话。 */
export type TermAgentInfo = {
  kind: AgentKind
  /** 仅从「新对话」进入且尚未提交首条消息时设置。 */
  newChat?: true
  /** 终端里会话的 id；Codex 新建或分支时官方 CLI 不能预先指定，为空 */
  sessionId?: string
  from?: string
  fork?: boolean
  /** 已传给 CLI 的分支名称，会话进入列表之前用于显示 */
  forkName?: string
}

export const TERMINAL_FORK_NAME_LIMIT = 240

export function normalizeTerminalForkName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const name = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim()
  return Array.from(name).slice(0, TERMINAL_FORK_NAME_LIMIT).join('').trimEnd() || undefined
}

// 会话 id 会拼进 Shell 命令行，只接受字母、数字与少量分隔符，杜绝注入。
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export function isAgentSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_RE.test(value)
}

const MESSAGE_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** 分支位置会交给官方 SDK 在会话记录里查找，只接受消息 UUID。 */
export function isTerminalForkPoint(value: unknown): value is string {
  return typeof value === 'string' && MESSAGE_ID_RE.test(value)
}

/** 官方 CLI 能否在启动时指定新会话的 id（Claude `--session-id`、pi `--session-id`）。 */
export function agentTerminalPresetsSessionId(kind: AgentKind, launch: { from?: string; fork?: boolean } = {}): boolean {
  if (kind === 'claude') return true
  // pi 的 --fork 不接受新 id；接续原会话时 id 就是原 id。
  if (kind === 'pi') return !(launch.from && launch.fork)
  return false
}

/**
 * 交互式 CLI 的官方参数。新建会话时 sessionId 由调用方生成；接续时 from 为原会话。
 * Claude：--session-id / --resume / --fork-session；Codex：resume / fork 子命令；pi：--session-id / --session / --fork。
 */
export function agentTerminalArgs(kind: AgentKind, launch: { sessionId?: string; from?: string; fork?: boolean; model?: string; effort?: string }): string[] {
  const { sessionId, from, fork } = launch
  switch (kind) {
    case 'claude':
      // 续接沿用原会话自身的配置。分支由 CLI 沿用原会话的模型，强度会回到默认值，需要时单独传入。
      if (!from) return [...(sessionId ? ['--session-id', sessionId] : []),
        ...(launch.model ? ['--model', launch.model] : []), ...(launch.effort ? ['--effort', launch.effort] : [])]
      if (!fork) return ['--resume', from]
      return [...(sessionId ? ['--session-id', sessionId] : []), '--fork-session', '--resume', from,
        ...(launch.effort ? ['--effort', launch.effort] : [])]
    case 'codex':
      if (!from) return []
      return fork ? ['fork', from] : ['resume', from]
    case 'pi':
      if (!from) return sessionId ? ['--session-id', sessionId] : []
      return fork ? ['--fork', from] : ['--session', from]
  }
}
