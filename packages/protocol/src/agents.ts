import type { AgentKind } from './messages'

/**
 * 当前版本的桥对各 Agent 实现了哪些能力。界面按能力决定入口是否可用，不按 agent id 判断。
 * 这里写的是 QingCode 的实现情况，不代表 Agent 本身的上限；说明见 docs/agent-capabilities.md。
 * Claude、pi 的方法级能力由 server/src/agentCapabilities.test.ts 核对，声明与实现须一起改。
 */
export type AgentCapabilities = {
  messageTranslation?: boolean
  serviceTiers: boolean
  approvals: boolean
  /** 对话消息可携带轮次结束后仍可回答的结构化提问。 */
  asyncQuestions: boolean
  threadGoals: boolean
  rateLimits: boolean
  /** pi 的 OpenCode Go 提供方专用，不走通用账号额度 RPC。 */
  openCodeGoQuota: boolean
  /** 桌面可核对外部换号，用户确认后仅重启空闲进程。 */
  accountSync: boolean
  accountScope: 'target' | 'provider'
  accessModes: boolean
  agentConfigDir: boolean
  /** 临时会话可禁用全部工具。 */
  ephemeralNoTools: boolean
  rename: boolean
  delete: boolean
  fork: boolean
  /** 使用原对话的上下文创建不落盘的分支。 */
  ephemeralFork: boolean
  /** 电脑版侧聊使用的分支类型。 */
  sideChatFork: 'temporary' | 'persistent'
  archive: boolean
  /** thread/read 可返回对话在目标机上的原始存储路径。 */
  sessionStoragePath: boolean
  /** 原会话内回退到某一轮之前（编辑重发）。 */
  revert: boolean
  /** 能在保留同轮前文的前提下回退到引导消息之前。仅支持整轮回退时必须为 false。 */
  revertSteeredTurn: boolean
  /** 在同一原生会话中从第一轮重新开始。 */
  revertFirstTurn: boolean
  /** Claude SDK 可更换原生会话，保留 QingCode 对话 ID。还须核对目标返回的对话字段。 */
  claudeFirstTurnReset?: boolean
  compact: boolean
  /** 原生手动压缩可以接受用户填写的保留重点。 */
  compactInstructions: boolean
  steer: boolean
  skills: boolean
  /** 列出并停止轮次外仍在运行的后台任务。Codex 由进程握手回传实际开关。 */
  backgroundTasks: boolean
  /** 读取运行中会话的原生斜杠命令。 */
  commandList: boolean
  /** 把文件回到某一轮开始前。 */
  rewindFiles: boolean
  /** Git 代码快照与原生 Agent 回滚接口相互独立。 */
  worktreeCheckpoints?: boolean
  /** 只规划不执行的访问模式。 */
  planMode: boolean
  /** 历史轮次带计划清单，打开会话时可到更早的页里补读最新一份。 */
  historyPlan: boolean
  /** Source of the optional preview on a cold, explicit history open. */
  historyPreview?: 'turnSummary' | 'savedReply'
  /** 支持在输入框显示 Agent 或其扩展提供的下一条提示词建议。 */
  promptSuggestions: boolean
  /** 读取当前会话的 MCP 服务状态。 */
  mcpStatus: boolean
  /** 按系统提示词、工具、记忆文件、消息等分类读取运行中会话的上下文占用。 */
  contextBreakdown: boolean
  /** 结构化对话按实际流事件和用量给出速度，旧目标可不提供。 */
  tokenSpeed?: boolean
  /** 通过官方接口重新读取 Codex 进程内所有会话的 MCP 配置。 */
  mcpReload: boolean
  /** 发布版可能在请求失败后静默等待首轮重试。 */
  silentFirstRetry: boolean
  /** The target can reconnect a persistent thread and stop an exact quiet turn. */
  threadRecovery?: true
  /** 默认支持结构化对话（主聊、侧聊、对话页）。 */
  chat: boolean
  /** 支持 SDK 结构化对话。未保存偏好时默认使用，用户可按目标改用终端或终端聊天。 */
  sdkChat?: boolean
  /** 可在终端里运行官方交互式 CLI（终端对话模式），并与对话互相分支接续。 */
  terminalMode: boolean
  /** 同一个交互式终端可切换为聊天视图。 */
  terminalChat?: boolean
  /** 实际可用性由本次 chatRead 回报，旧目标继续使用轮询与提交回执。 */
  terminalChatEvents?: boolean
  /** 已绑定会话可按需返回用户发出的内嵌图片。 */
  terminalChatImages?: boolean
  /** 聊天视图可读取主会话最近一次调用的上下文用量。 */
  terminalChatUsage?: boolean
  /** CLI 会话文件中的离开回顾，仅终端聊天显示。 */
  terminalChatRecap?: boolean
  terminalChatSkills?: boolean
  terminalDeliveryCheck?: boolean
  terminalSubagents?: boolean
  terminalPermissionCycle?: boolean
  /** 用户确认后可重启终端会话，附带官方放权参数开放完全访问 */
  terminalFullAccessRestart?: boolean
  terminalEffortPicker?: boolean
  /** 可提交 `/effort <档位>` 直接切换思考强度。 */
  terminalEffortCommand?: boolean
  terminalEffortStatusSince?: string
  /** 可在聊天里经 /tasks 面板停止后台命令的最低已验证 CLI 版本。 */
  terminalStopTaskSince?: string
  /** Claude 交互式 CLI 的 /fast on|off，与 SDK 对话的 serviceTiers 分开判断。 */
  terminalFastMode?: boolean
  /** 仅跟进聊天发起的 Claude 模型确认和思考强度选择。 */
  terminalCommandPicker?: boolean
  /** 可打开 Claude 的回退菜单，由用户在原终端选择恢复位置和范围。 */
  terminalRewindPicker?: boolean
  /** 编辑终端聊天里的消息时，可经回退菜单把对话恢复到该消息之前的最低已验证 CLI 版本。 */
  terminalRewindToSince?: string
  /** 在同一 CLI 临时提问，不开启结构化侧聊。 */
  terminalSideQuestion?: boolean
  terminalChatDecisions?: boolean
  /** 仅在已确认的当前轮次提供终端聊天排队。 */
  terminalChatQueue?: boolean
  terminalSharedQueue?: boolean
  terminalChatSteer?: boolean
  terminalChatInsert?: boolean
  terminalPromptStash?: boolean
  /** 交互式 CLI 可在创建终端分支时用 --name 持久化名称的最低版本。 */
  terminalForkNameSince?: string
  /** 可从终端聊天里较早的回复创建分支，只继承到该回复为止的历史。 */
  terminalForkFromReply?: boolean
  /** 新建终端会话可用 --effort 指定本次会话思考强度的最低已验证 CLI 版本。 */
  terminalEffortFlagSince?: string
  /** Agent 不读 `.agents/skills` 时，由 server 以本地插件补上的最低已验证 CLI 版本；Codex 和 pi 自行读取，不声明。 */
  agentsSkillsSince?: string
}

export const PROMPT_SUGGESTION_METHOD = 'qingcode/promptSuggestion/updated'
export const PI_SESSION_NOTICE_METHOD = 'qingcode/pi/sessionNotice'
export type PiExtensionUi = { status: string[]; above: string[]; below: string[] }
export const COMPACT_INSTRUCTIONS_LIMIT = 4096

export const AGENT_CAPABILITIES: Readonly<Record<AgentKind, Readonly<AgentCapabilities>>> = {
  codex: {
    serviceTiers: true, approvals: true, asyncQuestions: true, threadGoals: true, rateLimits: true, openCodeGoQuota: false, accessModes: true, agentConfigDir: true, ephemeralNoTools: false,
    rename: true, delete: true, fork: true, ephemeralFork: true, archive: true, sessionStoragePath: true, revert: true, revertSteeredTurn: false, revertFirstTurn: true, compact: true, steer: true, skills: true,
    worktreeCheckpoints: true, compactInstructions: false, backgroundTasks: false, commandList: false, rewindFiles: false, planMode: false, historyPlan: false, historyPreview: 'turnSummary', promptSuggestions: true, mcpStatus: true, tokenSpeed: true, contextBreakdown: false, mcpReload: true, accountSync: true, accountScope: 'target',
    messageTranslation: true, sideChatFork: 'temporary', silentFirstRetry: true, threadRecovery: true, chat: true, terminalMode: true,
  },
  claude: {
    serviceTiers: true, approvals: true, asyncQuestions: false, threadGoals: false, rateLimits: true, openCodeGoQuota: false, accessModes: true, agentConfigDir: true, ephemeralNoTools: false,
    rename: true, delete: true, fork: true, ephemeralFork: true, archive: true, sessionStoragePath: true, revert: true, revertSteeredTurn: false, revertFirstTurn: false, claudeFirstTurnReset: true, compact: true, steer: true, skills: true,
    worktreeCheckpoints: true, compactInstructions: true, backgroundTasks: true, commandList: true, rewindFiles: true, planMode: true, historyPlan: true, historyPreview: 'savedReply', promptSuggestions: true, mcpStatus: true, tokenSpeed: true, contextBreakdown: true, mcpReload: false, accountSync: false, accountScope: 'target',
    messageTranslation: true, sideChatFork: 'persistent', silentFirstRetry: false, chat: false, sdkChat: true, terminalMode: true, terminalChat: true,
    terminalChatEvents: true, terminalChatImages: true, terminalChatUsage: true, terminalChatRecap: true, terminalChatSkills: true, terminalDeliveryCheck: true, terminalSubagents: true,
    terminalRewindPicker: true, terminalRewindToSince: '2.1.348', terminalSideQuestion: true, terminalChatDecisions: true,
    terminalPermissionCycle: true, terminalFullAccessRestart: true, terminalEffortPicker: true, terminalEffortCommand: true, terminalEffortStatusSince: '2.1.304', terminalStopTaskSince: '2.1.353', terminalFastMode: true,
    terminalCommandPicker: true, terminalChatQueue: true,
    terminalSharedQueue: true, terminalChatSteer: true, terminalChatInsert: true, terminalPromptStash: true, terminalForkNameSince: '2.1.76', terminalForkFromReply: true,
    terminalEffortFlagSince: '2.1.346', agentsSkillsSince: '2.1.356',
  },
  pi: {
    serviceTiers: false, approvals: false, asyncQuestions: false, threadGoals: false, rateLimits: false, openCodeGoQuota: true, accessModes: false, agentConfigDir: false, ephemeralNoTools: true,
    rename: true, delete: false, fork: true, ephemeralFork: false, archive: true, sessionStoragePath: true, revert: true, revertSteeredTurn: false, revertFirstTurn: true, compact: true, steer: true, skills: true,
    worktreeCheckpoints: true, compactInstructions: true, backgroundTasks: false, commandList: true, rewindFiles: false, planMode: false, historyPlan: false, historyPreview: 'savedReply', promptSuggestions: true, mcpStatus: true, tokenSpeed: true, contextBreakdown: false, mcpReload: false, accountSync: false, accountScope: 'provider',
    messageTranslation: true, sideChatFork: 'persistent', silentFirstRetry: false, chat: true, terminalMode: true, terminalForkNameSince: '0.78.0',
  },
}

/** 在终端里继续同一会话的官方命令。 */
export function agentResumeCommand(agent: AgentKind, threadId: string): string {
  switch (agent) {
    case 'codex': return `codex resume ${threadId}`
    case 'claude': return `claude --resume ${threadId}`
    case 'pi': return `pi --session ${threadId}`
  }
}

/** 未保存偏好时默认使用 SDK 对话，用户选过终端或终端聊天的目标保持原选择。 */
export function agentSdkSelected(agent: AgentKind, prefs?: { terminalView?: string }): boolean {
  return AGENT_CAPABILITIES[agent].sdkChat === true && prefs?.terminalView !== 'chat' && prefs?.terminalView !== 'terminal'
}

/** 该目标能否使用结构化对话。旧的 conversationMode 不影响 Claude。 */
export function agentChatEnabled(agent: AgentKind, prefs?: { terminalView?: string }): boolean {
  return AGENT_CAPABILITIES[agent].chat || agentSdkSelected(agent, prefs)
}
