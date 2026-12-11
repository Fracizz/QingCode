import type { AgentAuthReadings, AgentKind, AgentPresets, CcusageReport, GlobalAccessModes, HiddenModels, ImportedUsageReport, UsageReports } from '@qn/codex-client'
import type { AgentConversationMode, AgentInstallSource, DelegationTask, ManagedGitWorktree, OfflinePluginTool, ProcessUsage, RgPluginInfo, RgPluginPlatform, RgPluginStatus, ScheduleAccessMode, TargetListState, TargetStateEvent } from '@qn/protocol'
import type { FontFamilyKey } from './fontFamilies'
import type { FontSizeKey } from './fontSizes'
import type { TerminalShortcutBar } from './terminalShortcuts'

/** 目标上可用的对话 Agent（mvp §11、T22）；缺省为 codex。 */
export type { AgentKind }

// 渲染进程 ↔ backend 的线协议类型（mvp.md §5）。这里只描述形状，不含任何 IO。

export type SshAuth =
  | { kind: 'password' }
  | { kind: 'key'; keyPath: string }
  | { kind: 'agent' }

/** 对话可以通过该 SSH 连接管理电脑项目；空目录范围时只登记，信任仍由电脑确认。 */
export type AgentProjectAccess = { enabled: boolean; trustRoot?: string }

export type DelegationWorker = {
  targetId: string
  agents: AgentKind[]
  /** 每种 Agent 的访问档位，缺省按 defaultScheduleAccess。 */
  access?: Partial<Record<AgentKind, ScheduleAccessMode>>
}

export type DelegationSettings = {
  enabled: boolean
  coordinators: string[]
  workers: DelegationWorker[]
  maxRunning: number
  /** 用户允许 Agent 使用已连接目标上的受信任项目，并确认默认访问档位。 */
  useConnectedTargets?: boolean
  /** 允许主控 Agent 代批执行方的工具审批（T55 §12.5）；缺省关闭，开启须确认。 */
  coordinatorApprovals?: boolean
}

export type DelegatedTask = DelegationTask & {
  originTargetId: string
  originThreadId?: string
  originTerminalId?: string
  originAgent?: AgentKind
  workerTargetId: string
  /** 桌面发起任务的时间，用于固定执行方顺序。旧记录可回退到 createdAt。 */
  dispatchedAt?: number
  /** 桌面向执行方提交初始运行请求时选用的连接。 */
  dispatchRoute?: DelegationDispatchRoute
  prompt: string
  /** Agent 派发时给出的短任务名；缺省由界面从 prompt 第一行推出。 */
  title?: string
  /** 用户在界面派发时为 'user'；缺省为 Agent 经 CLI 派发。 */
  initiator?: 'user'
  /** 发起方项目目录（界面派发必填），用于应用补丁。 */
  originCwd?: string
  /** 采纳时写回执行机的这个分支。 */
  workerBranch?: string
  /** 同一次多选派发的任务共用。 */
  groupId?: string
  /** 最近一次应用改动的记录。 */
  applied?: { mode: DelegationApplyMode; at: number; branch?: string; path?: string }
  /** 主控代批过的审批次数，界面据此标注；明细不落盘正文。 */
  coordinatorApproved?: number
  /** 用户在看板上关闭的时间：只从看板、托盘和侧栏隐藏，不动执行方的工作区。 */
  dismissed?: number
  /** 用户在桌面看板上忽略了当前提醒。 */
  attentionIgnored?: true
}

/** T55 §12：派发对话框里一个可选执行方。 */
export type DelegationCandidate = {
  targetId: string
  name: string
  ready: boolean
  /** 与发起方是同一目标 */
  self: boolean
  /** 设置允许且目标上未停用的 Agent */
  agents: { agent: AgentKind; access: ScheduleAccessMode }[]
  /** 执行方上对应的项目目录：同目标即源目录；跨目标按 Git 远端匹配受信任项目，并映射子目录。 */
  mirror?: { path: string; projectName: string; match: 'same' | 'remote'; git: boolean }
  /** 自动基线：发起方 HEAD；present=false 时派发会先经桌面传 bundle。 */
  base?: { sha: string; branch: string | null; present: boolean }
  problem?: 'offline' | 'no_mirror' | 'no_agents' | 'not_git'
  projects?: { name: string; path: string; git?: boolean }[]
}

/**
 * 「交给当前对话安排」前登记用户为每个执行方确认的访问档位，主控随后派发时按次取用。
 * 档位只给这一次安排的发起会话（普通对话 originThreadId 或 Agent 终端 originTerminalId，二选一），
 * 同一连接上的其他对话或终端拿不到。
 */
export type DelegationGrantParams = {
  originTargetId: string
  originThreadId?: string
  originTerminalId?: string
  workers: { targetId: string; agent: AgentKind; access: ScheduleAccessMode }[]
  fullAccessAcknowledged?: boolean
}

/** 「交给当前对话安排」用独立工作区时，先把基线提交传到各执行方，主控派发时按这个提交建工作区。 */
export type DelegationBaseParams = {
  originTargetId: string
  originCwd: string
  /** 缺省为发起方 HEAD */
  base?: string
  workers: { targetId: string; agent: AgentKind; cwd: string }[]
}

export type DelegationStartParams = {
  originTargetId: string
  originCwd: string
  originThreadId?: string
  originTerminalId?: string
  prompt: string
  /** 1–4 个；cwd 缺省用候选的 mirror.path */
  /** label 为执行方在任务分工里的称呼，缺省用连接名。 */
  /** model / effort 缺省跟随执行方 Agent 配置；effort 只在指定 model 时生效。 */
  /** images 为对话框附图在该执行方机器上的绝对路径（由桌面先写到执行方项目的 .qingcode/terminal-paste/ 下）。 */
  workers: { targetId: string; agent: AgentKind; cwd?: string; access?: ScheduleAccessMode; label?: string; model?: string; effort?: string; serviceTier?: string; images?: string[] }[]
  fullAccessAcknowledged?: boolean
  mode: 'worker' | 'worktree' | 'shared'
  /** 仅 worktree 模式；缺省为发起方 HEAD */
  base?: string
}

export type DelegationReviewFile = {
  path: string
  oldPath?: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  binary: boolean
  additions: number
  deletions: number
  /** 该文件的统一 diff 文本（含 diff --git 头）；二进制文件只有头部 */
  diff: string
}

export type DelegationReview = { base: string; head: string; files: DelegationReviewFile[]; truncated?: true; revision?: string }

export type DelegationApplyMode = 'branch' | 'current' | 'worker'

export type DelegationApplyResult = {
  mode: DelegationApplyMode
  files: number
  /** 3-way 合并留下冲突标记的文件 */
  conflicts: string[]
  /** mode=branch 时在发起方新建的独立工作区 */
  worktree?: ManagedGitWorktree
}

export type SshTargetInput = {
  id?: string
  name: string
  /** 编辑时省略则沿用原备注，空字符串清除。 */
  note?: string
  host: string
  port: number
  username: string
  auth: SshAuth
  /** 缺省按 SSH 主机匹配已登记的 peer；false 仅用普通连接。 */
  agentCliXPeer?: string | false
  agentProjects?: AgentProjectAccess
}

export type SshTarget = {
  id: string
  kind: 'ssh'
  name: string
  note?: string
  host: string
  port: number
  username: string
  auth: SshAuth
  agentCliXPeer?: string | false
  agentProjects?: AgentProjectAccess
  /** 缺省为启用，兼容旧连接。 */
  enabled?: boolean
  /** 旧连接未保存此项时默认开启。 */
  autoConnectOnStartup?: boolean
  /** 已经 SSH 开启的直连加速：连接时先试 TLS 直连，失败回退 SSH；授权 token 存 secrets（directToken） */
  direct?: SshDirect
  /** 仅 targets.list 返回时附带（不落盘）：是否已保存可用的密码（password 认证）或私钥口令（key 认证） */
  hasSavedSecret?: boolean
}

export type SshDirect = {
  /** 直连拨号地址（缺省为 SSH 主机），可填 frp/Tailscale 地址 */
  host: string
  port: number
  /** 证书 DER 的 SHA-256，小写十六进制 */
  fingerprint: string
  /** 远端授权 id，关闭时用于撤销 */
  grantId: string
}

export type EnableDirectParams = {
  id: string
  /** 已有监听时沿用远端配置，只签发本机授权 */
  reuseListener?: boolean
  /** 远端监听地址，host:port 或 port；缺省 47390 */
  listen?: string
  /** 写进连接配置的拨号地址；缺省为 SSH 主机 */
  host?: string
  /** 允许公网来源（默认只接受局域网/Tailscale/本机转发） */
  allowPublic?: boolean
  password?: string
  passphrase?: string
}

export const SSH_ROUTES = ['agent-cli-x', 'agent-cli-x-bundled', 'ssh-fallback', 'missing', 'no-peer', 'peers-unavailable'] as const
export type SshRoute = typeof SSH_ROUTES[number]
export type DelegationDispatchRoute = 'local' | 'ssh' | SshRoute

/** 连接测试结果：认证通过且远端环境满足部署要求。 */
export type TargetProbe = { os: string; nodeVersion: string; sshRoute?: SshRoute }

export type SshNodeInstallPhase = 'connecting' | 'downloading' | 'uploading' | 'verifying' | 'finishing'

export type SshNodeInstallParams = { operationId: string; password?: string; passphrase?: string } & (
  { id: string } | { input: SshTargetInput }
)

/** 服务端直连：远端自行运行 `qn-server.cjs serve`，桌面端经 TLS（证书指纹固定）连接；token 存 secrets。 */
export type DirectTarget = {
  id: string
  kind: 'direct'
  name: string
  note?: string
  host: string
  port: number
  enabled?: boolean
  /** 证书 DER 的 SHA-256，小写十六进制 */
  fingerprint: string
}

export type DirectTargetInput = {
  id?: string
  kind: 'direct'
  name: string
  /** 编辑时省略则沿用原备注，空字符串清除。 */
  note?: string
  host: string
  port: number
  fingerprint: string
  /** 新建时必填；编辑时不传则沿用已保存的 */
  token?: string
}

export type LocalTarget = { id: 'local'; kind: 'local'; name: string }
export type Target = LocalTarget | SshTarget | DirectTarget

export const LOCAL_TARGET: LocalTarget = { id: 'local', kind: 'local', name: '本机' }

export type { TargetState, TargetStateEvent } from '@qn/protocol'

export type HostKeyPrompt = {
  promptId: string
  host: string
  port: number
  fingerprint: string
  kind: 'new' | 'changed'
  previous?: string
}

export type Project = {
  /** 本机曾为该项目保存定时任务，目标离线时无法确认任务已暂停。 */
  hasSchedules?: true
  id: string
  targetId: string
  name: string
  path: string
  lastOpenedAt: number
  /** 工作区信任：false 时禁止运行配置，Agent 只能用默认权限。旧数据缺省视为已信任。 */
  trusted: boolean
  /** 用户在项目管理里隐藏的项目：电脑侧栏与手机端都不显示。缺省为显示。 */
  hidden?: boolean
  /** 项目组：路径是包含多个项目的父目录，在这里开的对话以父目录为工作目录。 */
  group?: true
  /** 所属项目组的 ID；成员与项目组在同一目标上，路径位于组目录之内。 */
  groupId?: string
  /** 同一目标上的附加目录（绝对路径）：对话仍以 path 为工作目录，Agent 可读写这些目录并加载其中的技能。 */
  extraDirs?: string[]
}

export type ProjectGroupImport = {
  targetId: string
  path: string
  name?: string
  /** 新加入的项目使用这个信任选择，已保存的项目沿用原状态。 */
  trusted: boolean
  memberPaths: string[]
}

export type FileDownloadProgress = { written: number; total: number }

export type MobileSettings = {
  enabled: boolean
  terminalEnabled?: boolean
  webOrigin?: string
  webHttpEnabled?: boolean
  webHttpAddresses?: string[]
  port: number
  hasPassword: boolean
  publicAddresses: string[]
  lanAddresses: string[]
  fingerprint: string
  running: boolean
  error?: string
}
export type MobileSettingsView = MobileSettings
export type MobileSettingsInput = {
  enabled?: boolean
  terminalEnabled?: boolean
  webOrigin?: string
  webHttpEnabled?: boolean
  port?: number
  password?: string
  publicAddresses?: string[]
}
export type MobileDevice = {
  id: string
  name: string
  pairedAt: number
  lastSeenAt: number
  lastIp: string
}
export type MobileDeviceInfo = MobileDevice
export type MobileConnectionInfo = { text: string; link: string }
export type MobileRegenerateResult = { fingerprint: string }

// 明文只存在于内存与 safeStorage 密文之间，禁止写入日志或普通 JSON。
export type SavedSecret = {
  password?: string
  passphrase?: string
  /** 直连目标的授权 token */
  token?: string
  /** SSH 目标开启直连加速后的授权 token */
  directToken?: string
}

export type LegacyCounts = {
  connections: number
  localProjects: number
  sshProjects: number
  secrets: number
}

export type LegacyDetectResult = {
  found: boolean
  path: string
  counts: LegacyCounts
}

export type LegacySkipped = { kind: string; name: string; reason: string }

export type LegacyImportResult = {
  imported: { targets: number; projects: number; hostKeys: number; secrets: number }
  skipped: LegacySkipped[]
  sourceCleanup?: 'removed' | 'retained' | 'failed'
}

// T23 设置界面：字段名是写入 userData/settings.json 的白名单，未知字段一律丢弃。
export type SettingsSendKey = 'enter' | 'ctrlEnter' | 'ctrlEnterNewline'

export function isSettingsSendKey(value: unknown): value is SettingsSendKey {
  return value === 'enter' || value === 'ctrlEnter' || value === 'ctrlEnterNewline'
}

export type SettingsDensity = 'comfortable' | 'compact'
/** 界面主题：深色为默认，灰色是抬亮的中性灰，浅色是白底。 */
export type SettingsTheme = 'dark' | 'gray' | 'light'
/** 终端 GPU 渲染档位：自动尝试 WebGL 并按需回退 DOM；开强制尝试；关只用 DOM。 */
export type TerminalGpuAcceleration = 'auto' | 'on' | 'off'
export type SettingsAgentKind = AgentKind
export type DefaultAgents = Partial<Record<string, SettingsAgentKind>>
export const AUTO_ARCHIVE_DAYS = [0, 1, 7, 14, 30, 60, 90, 180] as const
export type AutoArchiveDays = (typeof AUTO_ARCHIVE_DAYS)[number]
export const DEFAULT_SESSION_PREVIEW_COUNT = 10
export const SESSION_PREVIEW_COUNTS = Array.from({ length: 20 }, (_, index) => index + 1)

export function isAutoArchiveDays(value: unknown): value is AutoArchiveDays {
  return AUTO_ARCHIVE_DAYS.some((days) => days === value)
}

export function isSessionPreviewCount(value: unknown): value is number {
  return typeof value === 'number' && SESSION_PREVIEW_COUNTS.includes(value)
}

/** 底栏资源胶囊与资源面板的采样间隔（秒）。 */
export const DEFAULT_RESOURCE_REFRESH_SECONDS = 5
export const RESOURCE_REFRESH_SECONDS = [3, 4, 5, 6, 7, 8, 9, 10] as const

export function isResourceRefreshSeconds(value: unknown): value is number {
  return typeof value === 'number' && (RESOURCE_REFRESH_SECONDS as readonly number[]).includes(value)
}

export type AgentPrefs = {
  enabled: boolean
  /** 可执行文件绝对路径；留空表示由目标机自动解析 */
  path?: string
  /** 仅 Codex / Claude：CODEX_HOME / CLAUDE_CONFIG_DIR，只存路径字符串，不读其中内容 */
  configDir?: string
  /** 仅 Codex：启动时协商官方实验预测接口。 */
  promptSuggestions?: boolean
  /** 仅 Codex：启动时协商官方实验后台终端接口。 */
  backgroundTasks?: boolean
  /** 该目标上新建对话的默认入口；缺省为 chat，terminal 表示在终端里运行官方交互式 CLI。 */
  conversationMode?: AgentConversationMode
}
export type AppSettings = {
  general: Record<FontFamilyKey, string> & Record<FontSizeKey, number> & {
    sendKey: SettingsSendKey
    restoreLastTargetOnStartup: boolean
    autoArchiveDays: AutoArchiveDays
    globalAccessModes: GlobalAccessModes
    density: SettingsDensity
    theme: SettingsTheme
    /** 字号默认值的版本，用于把旧默认值迁移到新默认（见 shared/fontSizes.ts），界面不展示 */
    fontSizesVersion: number
    sessionPreviewCount: number
    codexQuotaRefreshMinutes: number
    showTurnDelivery: boolean
    /** 底栏显示 CPU 与内存胶囊；关闭后不再采样。 */
    showResourceMetrics: boolean
    /** 资源胶囊与资源面板的采样间隔，3～10 秒。 */
    resourceRefreshSeconds: number
    /** 有对话轮次在运行或 Agent 终端在工作时阻止系统休眠 */
    keepAwake: boolean
    /** 用户在模型选择器里隐藏的模型 id，按 Agent 各一份；没有隐藏项时省略。手机经网关只读。 */
    hiddenModels?: HiddenModels
    /** 设置页一键安装 Agent 用的 npm 源；缺省为官方源，选过中国镜像才写入。 */
    agentInstallSource?: AgentInstallSource
    /** 终端 GPU 加速档位；缺省即 auto；auto 不写入，保持旧设置文件形状。 */
    terminalGpuAcceleration?: TerminalGpuAcceleration
  }
  /** 按目标 id 分组，每个 agent 一份偏好 */
  agents: Record<string, Partial<Record<SettingsAgentKind, AgentPrefs>>>
  /** 每个目标独立保存新会话的默认 Agent，缺省时自动选择。 */
  defaultAgents: DefaultAgents
  agentPresets?: AgentPresets
  /** 按目标 id 开启终端预热：后台为当前项目准备 Shell 与默认方式为终端的 Agent。 */
  terminalPrewarm?: Record<string, true>
  /** 按目标 id 设置 Agent 终端空闲休眠的分钟数，0 关闭；缺省 30 分钟，默认值不写入。 */
  terminalHibernate?: Record<string, number>
  /** 电脑终端快捷键栏的自定义键；默认空栏不写入文件，手机经网关只读名称与文本。 */
  terminalShortcuts?: TerminalShortcutBar
}
export type AppSettingsPatch = {
  general?: Omit<Partial<AppSettings['general']>, 'globalAccessModes'> & {
    globalAccessModes?: Partial<GlobalAccessModes>
  }
  agents?: Record<string, Partial<Record<SettingsAgentKind, Partial<AgentPrefs>>>>
  /** null 清除该目标的默认项。 */
  defaultAgents?: Partial<Record<string, SettingsAgentKind | null>>
  /** false 关闭该目标的终端预热。 */
  terminalPrewarm?: Record<string, boolean>
  /** 目标 id → 空闲休眠分钟数，0 关闭；写入 30 即恢复默认。 */
  terminalHibernate?: Record<string, number>
  /** 按目标替换该目标的预设，空数组表示清除。 */
  agentPresets?: AgentPresets
  /** 整份替换快捷键栏；默认空栏表示清除所有自定义键。 */
  terminalShortcuts?: TerminalShortcutBar
}
export type AppInfo = {
  name: string
  version: string
  /** 仅 Linux 填写：终端自动模式在 Wayland 下回退 DOM 渲染。 */
  displayServer?: 'wayland' | 'x11'
}

/** 本机 QingCode 应用自身的资源占用（`app.metrics`），口径与目标机的 ProcessUsage 一致。 */
export type AppMetrics = {
  /** 与 ProcessUsage 同口径（cpu 为整机百分比，memory 字节） */
  main: ProcessUsage
  renderer: ProcessUsage
  /** GPU、utility（含 backend 自身）等其他 Electron 进程 */
  other: ProcessUsage
}

export interface BackendMethods {
  'delegation.getSettings': { params: void; result: DelegationSettings }
  'delegation.saveSettings': { params: DelegationSettings; result: DelegationSettings }
  'delegation.list': { params: void; result: DelegatedTask[] }
  'delegation.cleanup': { params: { id: string }; result: void }
  'delegation.stop': { params: { id: string }; result: void }
  /** 用户在卡片上答复终端执行方（Claude）的待审批项；转调执行目标 daemon 的 delegation.approve。 */
  'delegation.decide': { params: { targetId: string; id: string; requestId: string; decision: 'accept' | 'decline' }; result: void }
  /** 关闭或恢复已结束的任务；只改桌面记录。 */
  'delegation.dismiss': { params: { id: string; dismissed: boolean }; result: DelegatedTask }
  /** 忽略或恢复看板上的当前提醒；只改桌面记录。 */
  'delegation.ignoreAttention': { params: { id: string; attention: string; ignored: boolean }; result: DelegatedTask }
  'delegation.candidates': { params: { targetId: string; cwd: string }; result: DelegationCandidate[] }
  'delegation.start': { params: DelegationStartParams; result: DelegatedTask[] }
  'delegation.grantAccess': { params: DelegationGrantParams; result: void }
  /** 安排没有送达主控（填入终端或发送失败）时撤回刚登记的档位。 */
  'delegation.revokeAccess': { params: DelegationGrantParams; result: void }
  /** 返回实际使用的基线（自动时为发起方 HEAD 的提交号）。 */
  'delegation.prepareBase': { params: DelegationBaseParams; result: { base: string } }
  'delegation.terminalGuide': { params: { targetId: string; termId: string }; result: string }
  'delegation.send': { params: { id: string; prompt: string }; result: DelegatedTask }
  'delegation.review': { params: { id: string }; result: DelegationReview }
  'delegation.apply': { params: { id: string; mode: DelegationApplyMode; revision?: string }; result: DelegationApplyResult }
  'plugins.list': { params: void; result: RgPluginInfo[] }
  'plugins.ccusageList': { params: void; result: RgPluginInfo[] }
  'plugins.import': { params: { path: string }; result: RgPluginInfo & { tool: OfflinePluginTool } }
  'plugins.forget': { params: { platform: RgPluginPlatform; tool?: OfflinePluginTool }; result: void }
  'plugins.status': { params: { id: string; tool?: OfflinePluginTool }; result: RgPluginStatus }
  'plugins.install': { params: { id: string; info: RgPluginInfo; tool?: OfflinePluginTool }; result: RgPluginStatus }
  'plugins.installCcusage': { params: { id: string }; result: RgPluginStatus }
  'plugins.cancelInstall': { params: { id: string }; result: { cancelled: boolean } }
  'plugins.remove': { params: { id: string; tool?: OfflinePluginTool }; result: RgPluginStatus }
  'usageReports.list': { params: { targetId: string; preferLive?: boolean; agent?: AgentKind; refresh?: boolean; timeZone?: string }; result: UsageReports }
  'usageReports.read': { params: { targetId: string; agent: AgentKind; refresh?: boolean; timeZone?: string }; result: CcusageReport | null }
  'usageReports.import': { params: { targetId: string; agent: AgentKind; text: string }; result: ImportedUsageReport }
  'usageReports.remove': { params: { targetId: string; agent: AgentKind }; result: void }
  'targets.list': { params: void; result: Array<Target & TargetListState> }
  'targets.save': { params: SshTargetInput | DirectTargetInput; result: SshTarget | DirectTarget }
  'targets.remove': { params: { id: string }; result: void }
  'target.setEnabled': { params: { id: string; enabled: boolean }; result: void }
  'target.setAutoConnectOnStartup': { params: { id: string; enabled: boolean }; result: void }
  'target.connect': {
    params: { id: string; password?: string; passphrase?: string; remember?: boolean; startup?: boolean }
    result: void
  }
  'target.forceUpdate': { params: { id: string }; result: { version: string; updated: boolean } }
  'target.installNode': { params: SshNodeInstallParams; result: TargetProbe }
  'target.cancelNodeInstall': { params: { operationId: string }; result: boolean }
  /** 用表单里的当前值试连，不保存、不部署；带 id 时未填的密码/口令取已保存的。 */
  'target.test': {
    params: SshTargetInput & { password?: string; passphrase?: string }
    result: TargetProbe
  }
  'target.forgetSecret': { params: { id: string }; result: void }
  /** 经 SSH 在远端开启直连并为本机签发授权，结果写回目标配置；之后连接优先直连 */
  'target.enableDirect': { params: EnableDirectParams; result: SshTarget }
  /** 经 SSH 撤销本机授权并清除直连配置（远端监听保留给其它客户端） */
  'target.disableDirect': {
    params: { id: string; password?: string; passphrase?: string }
    result: SshTarget
  }
  'projects.list': { params: { targetId?: string }; result: Project[] }
  'projects.save': {
    params: {
      id?: string; targetId: string; name?: string; path: string; trusted?: boolean; hidden?: boolean
      /** null 表示移出项目组 */
      groupId?: null
      /** 省略时沿用已保存的附加目录，空数组清除 */
      extraDirs?: string[]
    }
    result: Project
  }
  /** 把父目录保存为项目组，并加入所选的子目录项目 */
  'projects.importGroup': { params: ProjectGroupImport; result: { group: Project; members: Project[] } }
  'projects.remove': { params: { id: string }; result: void }
  'legacy.detect': { params: { path?: string }; result: LegacyDetectResult }
  'legacy.import': {
    params: { path?: string; includeSecrets: boolean }
    result: LegacyImportResult
  }
  'target.disconnect': { params: { id: string }; result: void }
  'browserPreview.forward': {
    params: { targetId: string; port: number; host?: 'localhost' | '127.0.0.1' | '::1' }
    result: { id: string; port: number }
  }
  'browserPreview.release': { params: { id: string }; result: void }
  'hostKey.respond': { params: { promptId: string; accept: boolean }; result: void }
  'server.req': {
    params: { targetId: string; method: string; params?: unknown }
    result: unknown
  }
  'codex.send': { params: { targetId: string; agent?: AgentKind; msg: unknown }; result: void }
  'mobile.agentAuth': { params: { id: string }; result: AgentAuthReadings }
  'mobile.getSettings': { params: void; result: MobileSettings }
  'mobile.saveSettings': { params: MobileSettingsInput; result: MobileSettings }
  'mobile.connectionInfo': { params: { address: string }; result: MobileConnectionInfo }
  'mobile.pairQr': { params: { address: string }; result: { rows: string[] } }
  'mobile.webQr': { params: { link: string }; result: { rows: string[] } }
  'mobile.devices': { params: void; result: MobileDevice[] }
  'mobile.revokeDevice': { params: { id: string }; result: void }
  'mobile.regenerateCert': { params: void; result: MobileRegenerateResult }
  'settings.get': { params: void; result: AppSettings }
  'settings.save': { params: AppSettingsPatch; result: AppSettings }
  'app.info': { params: void; result: AppInfo }
  /** 本机应用自身进程的 CPU/内存；只能由 main 的 app.getAppMetrics() 取得，经 parentPort 转发。 */
  'app.metrics': { params: void; result: AppMetrics }
}

export type BackendMethod = keyof BackendMethods
export type BackendParams<M extends BackendMethod> = BackendMethods[M]['params']
export type BackendResult<M extends BackendMethod> = BackendMethods[M]['result']

export interface BackendEvents {
  'delegation.changed': { task: DelegatedTask }
  'projects.changed': { targetId: string }
  'settings.access': { globalAccessModes: GlobalAccessModes }
  'settings.defaultAgents': Record<string, never>
  'target.state': TargetStateEvent
  'target.enabled': { id: string; enabled: boolean }
  'target.removed': { id: string }
  'browserPreview.closed': { id: string }
  'target.nodeInstallProgress': { operationId: string; phase: SshNodeInstallPhase }
  'hostKey.prompt': HostKeyPrompt
  'codex.recv': { targetId: string; agent?: AgentKind; seq: number | null; msg: unknown; replay?: true }
  'server.evt': { targetId: string; name: string; payload: unknown }
}

export type BackendEvent = keyof BackendEvents

export type BackendError = { code: string; message: string }

export type BackendRequest = { t: 'req'; id: number; method: string; params?: unknown }
export type BackendResponseOk = { t: 'res'; id: number; ok: true; result: unknown }
export type BackendResponseErr = { t: 'res'; id: number; ok: false; error: BackendError }
export type BackendResponse = BackendResponseOk | BackendResponseErr
export type BackendEventMessage = { t: 'evt'; name: string; payload: unknown }
export type WireMessage = BackendRequest | BackendResponse | BackendEventMessage

export type TypedRequest<M extends BackendMethod> = {
  t: 'req'
  id: number
  method: M
  params: BackendParams<M>
}

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

const hasOwn = (x: object, k: string): boolean => Object.prototype.hasOwnProperty.call(x, k)

export function isBackendRequest(x: unknown): x is BackendRequest {
  return (
    isRecord(x) &&
    x.t === 'req' &&
    typeof x.id === 'number' &&
    Number.isFinite(x.id) &&
    typeof x.method === 'string'
  )
}

export function isBackendResponse(x: unknown): x is BackendResponse {
  if (!isRecord(x) || x.t !== 'res' || typeof x.id !== 'number' || !Number.isFinite(x.id)) {
    return false
  }
  if (x.ok === true) return hasOwn(x, 'result')
  if (x.ok === false) {
    return (
      isRecord(x.error) &&
      (typeof x.error.code === 'string' || typeof x.error.code === 'number') &&
      typeof x.error.message === 'string'
    )
  }
  return false
}

export function isBackendEventMessage(x: unknown): x is BackendEventMessage {
  return (
    isRecord(x) && x.t === 'evt' && typeof x.name === 'string' && hasOwn(x, 'payload')
  )
}
