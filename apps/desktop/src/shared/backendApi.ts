import type { AgentAuthReadings, AgentKind, AgentPresets, CcusageReport, GlobalAccessModes, HiddenModels, ImportedUsageReport, LaterPreset, UsageReports } from '@qn/codex-client'
import type { AgentConversationMode, AgentInstallSource, MobileProjectAction, MobileProjectAdd, OfflinePluginTool, ProcessUsage, RgPluginInfo, RgPluginPlatform, RgPluginStatus, TargetListState, TargetStateEvent } from '@qn/protocol'
import type { ConfigExportParams, ConfigExportResult, ConfigImportParams, ConfigImportResult, ConfigOverview } from './configTransfer'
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

export type SshTargetInput = {
  id?: string
  name: string
  /** 编辑时省略则沿用原备注，空字符串清除。 */
  note?: string
  host: string
  port: number
  username: string
  auth: SshAuth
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

/** 本机 ~/.ssh 中已有的主机，供新建 SSH 连接时选用。 */
export type LocalSshHost = {
  /** config 来自 ~/.ssh/config；known 来自 known_hosts，只有地址和端口 */
  source: 'config' | 'known'
  name: string
  host: string
  port: number
  username?: string
  /** 缺省表示使用 ssh-agent */
  keyPath?: string
  /** 依赖 ProxyJump 或 ProxyCommand，当前无法直接连接 */
  proxied?: boolean
}

export type LocalSshHosts = { hosts: LocalSshHost[]; defaultKeyPath?: string }

/** 连接测试结果：认证通过且远端环境满足部署要求。 */
export type TargetProbe = { os: string; nodeVersion: string }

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
  /** 账户互联自动添加的节点（T61）：token 由账户登录取得；host/port 是 Hub 地址，lan 是局域网候选 `IPv4:端口`；name 是账户名单里的名称，用来区分用户是否单独改过名 */
  node?: { memberId: string; name?: string; lan?: string[] }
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

export type LocalTarget = { id: 'local'; kind: 'local'; name: string; enabled?: boolean }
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

export type ProjectSource = 'codex' | 'cursor'

/** 本机 Codex 或 Cursor 用过、目录仍然存在的项目。 */
export type ProjectSourceCandidate = {
  path: string
  name: string
  sources: ProjectSource[]
  /** 最近使用时间；0 表示来源没有记录 */
  lastUsedAt: number
  isRepo: boolean
  /** 已在本机项目列表中（含隐藏项目） */
  added: boolean
}

export type ProjectSourceScan = {
  /** 按最近使用排序 */
  projects: ProjectSourceCandidate[]
  /** 目录已不存在而未列出的数量 */
  missing: number
  /** SSH、WSL、网络路径等非本机目录的数量 */
  remote: number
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
  portal?: boolean
  browser?: boolean
  id: string
  name: string
  pairedAt: number
  lastSeenAt: number
  lastIp: string
  /** 当前持有事件流。来源仍看 lastIp，经 Hub 时为 hub。 */
  online: boolean
  /** 允许在浏览器打开完整工作台 */
  workbench?: boolean
}
export type MobileDeviceInfo = MobileDevice
export type MobileConnectionInfo = { text: string; link: string }
export type MobileRegenerateResult = { fingerprint: string }
export type HubDevice = {
  portal?: boolean
  webHttp?: boolean
  user?: string
  id: string
  name: string
  host: string
  port: number
  fingerprint: string
  online: boolean
  lastSeenAt: number
  bytes: number
}
export type HubWebStatus = { origin: string; httpOrigin: string; proxyOrigin?: string; ip?: true }
export type HubStatus = {
  member?: string
  hubFingerprint?: string
  portal?: boolean
  web?: HubWebStatus
  endpoint?: string
  deviceId?: string
  address?: string
  enabled: boolean
  connection: 'disabled' | 'connecting' | 'online' | 'offline' | 'revoked'
  error?: string
}
export type HubPairingInfo = MobileConnectionInfo & { rows: string[] }

// 账户互联（T61 §5）。密钥、token、签名不出现在任何返回值中，例外只有恢复码和加入链接。
/** lan 表示直连，hub 表示经 Hub 中转 */
export type AccountLinkVia = 'local' | 'ssh' | 'lan' | 'hub'
export type AccountMachine = {
  memberId: string
  name: string
  platform?: string
  /** 本机可用来管理它的连接 */
  targetId?: string
  /** 这台电脑的客户端身份，在 clients 里；界面把两者显示成一台设备 */
  desktopId?: string
  /** 节点证书指纹，用来对应 Hub 上的登记 */
  fingerprint?: string
  local: boolean
  online: boolean
  autostart?: boolean
  autostartSupported?: boolean
  addedAt: number
  /** 正连着这台机器的成员，含本机。via 缺省表示线路未知 */
  links: { memberId: string; via?: AccountLinkVia; chatActive?: boolean }[]
  /** 连接过之后才有 */
  projects?: AccountMachineProjects
  error?: string
}
/** 其他设备上的项目怎么出现在这台电脑 */
export type AccountMachineProjects = {
  /** 那台设备上有、这台电脑没有添加的项目。项目组只列组本身，count 为成员数 */
  available: { path: string; name: string; hidden?: boolean; count?: number }[]
}
/** syncAll 只补齐本次从该设备读到的项目，不订阅以后新增的项目。 */
export type AccountProjectChoice = { syncAll?: boolean; add?: string[]; forget?: string[] }
export type AccountClient = {
  memberId: string; kind: 'phone' | 'desktop'; name: string; self: boolean; addedAt: number
  /** 这台手机与本机的配对 id，最后一个是正在使用的；界面把配对和成员显示成一台设备 */
  pairings?: string[]
}
export type AccountStatus = {
  /** pending：早先版本加入的电脑，还没从其他电脑取得账户密钥，暂时不能增减设备 */
  state: 'none' | 'pending' | 'ready'
  accountId?: string
  /** Hub 登录沿用现有 mobile.hubLogin */
  hubEndpoint?: string
  machines: AccountMachine[]
  clients: AccountClient[]
  /** 可以加入但尚未加入的连接 */
  candidates: { targetId: string; name: string; connected: boolean }[]
  /** 尚未收到最新名单的机器数 */
  pendingSync: number
  /** 其他设备的加入申请，核对数字后允许或拒绝 */
  joinRequests?: AccountJoinPrompt[]
  error?: string
}
export type AccountJoinPrompt = {
  id: string; kind: 'phone' | 'desktop'; name: string; platform?: string
  /** 与申请的设备上显示的数字一致才能允许 */
  code: string
  expiresAt: number
}
/** 本机发出的申请。每台在线的电脑各有一组数字，任意一台允许即可 */
export type AccountJoinTicket = { peers: { name: string; code: string }[]; expiresAt: number }
/** created 已自动创建；joined 本来就在账户中；exists 此 Hub 上已有账户；unverified 有电脑离线，无法确认 */
export type AccountAutoCreateResult = 'created' | 'joined' | 'exists' | 'unverified'
export type AccountInviteInfo = { link: string; rows: string[]; expiresAt: number }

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
/** 界面各表面的材质，可与任一主题搭配。 */
export type SettingsMaterial = 'standard' | 'glass'
/** 玻璃透明度（%）。 */
export const MAX_GLASS_TRANSPARENCY = 100
/** 后方是任何内容时文字都达到对比度要求的最高透明度，见 docs/design/contrast.md §2.3。 */
export const LEGIBLE_GLASS_TRANSPARENCY = 40
export const GLASS_TRANSPARENCY_STEP = 5
export const DEFAULT_GLASS_TRANSPARENCY = LEGIBLE_GLASS_TRANSPARENCY

export function isSettingsMaterial(value: unknown): value is SettingsMaterial {
  return value === 'standard' || value === 'glass'
}

export function isGlassTransparency(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= MAX_GLASS_TRANSPARENCY && value % GLASS_TRANSPARENCY_STEP === 0
}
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
  /** 仅 Codex：启动时协商官方实验后台终端接口，缺省为开启。 */
  backgroundTasks?: boolean
  /** 该目标上新建对话的默认入口；缺省为 chat，terminal 表示在终端里运行官方交互式 CLI。 */
  conversationMode?: AgentConversationMode
  /** Claude 对话模式，缺省为 sdk。选择 chat 或 terminal 时运行官方交互式 CLI。 */
  terminalView?: 'terminal' | 'chat' | 'sdk'
}
export type AppSettings = {
  general: Record<FontFamilyKey, string> & Record<FontSizeKey, number> & {
    sendKey: SettingsSendKey
    restoreLastTargetOnStartup: boolean
    chatNotifications: boolean
    autoArchiveDays: AutoArchiveDays
    globalAccessModes: GlobalAccessModes
    density: SettingsDensity
    theme: SettingsTheme
    material: SettingsMaterial
    /** 玻璃材质透出后方内容的比例，0～40，步进 5。 */
    glassTransparency: number
    /** 字号默认值的版本，用于把旧默认值迁移到新默认（见 shared/fontSizes.ts），界面不展示 */
    fontSizesVersion: number
    sessionPreviewCount: number
    codexQuotaRefreshMinutes: number
    showTurnDelivery: boolean
    /** 对话中显示 Agent 查看的图片和工具返回的截图；关闭后不再读取。 */
    showViewedImages: boolean
    /** 对话回复中直接显示 Agent 写的 HTML 页面，并告诉 Agent 可以这样做。关闭后只显示链接。 */
    inlineHtml: boolean
    /** 对话菜单的「稍后处理」和项目里的「稍后」分组；关闭后对话留在原位置。 */
    showLater: boolean
    /** 「稍后处理」菜单的时间选项；缺省即默认选项，默认值不写入。 */
    laterPresets?: LaterPreset[]
    /** 底栏显示 CPU 与内存胶囊；关闭后不再采样。 */
    showResourceMetrics: boolean
    /** 资源胶囊与资源面板的采样间隔，3～10 秒。 */
    resourceRefreshSeconds: number
    /** 有对话轮次在运行或 Agent 终端在工作时阻止系统休眠 */
    keepAwake: boolean
    /** 用户在模型选择器里隐藏的模型 id，按 Agent 各一份；没有隐藏项时省略。手机经网关只读。 */
    hiddenModels?: HiddenModels
    /** 设置页一键安装 Agent 用的 npm 源；缺省为官方源，选过npm 镜像才写入。 */
    agentInstallSource?: AgentInstallSource
    /** 终端 GPU 加速档位；缺省即 auto；auto 不写入，保持旧设置文件形状。 */
    terminalGpuAcceleration?: TerminalGpuAcceleration
  }
  /** 按目标 id 分组，每个 agent 一份偏好 */
  agents: Record<string, Partial<Record<SettingsAgentKind, AgentPrefs>>>
  /** 每个目标独立保存新会话的默认 Agent，缺省时自动选择。 */
  defaultAgents: DefaultAgents
  agentPresets?: AgentPresets
  /** 终端预热按目标 id 保存，默认开启：后台为当前项目准备 Shell 与默认方式为终端的 Agent。 */
  terminalPrewarm?: Record<string, boolean>
  /** 按目标 id 设置 Agent 终端空闲休眠的分钟数，0 关闭；缺省关闭，默认值不写入。 */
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
  /** 目标 id → 空闲休眠分钟数，0 关闭；写入 0 即恢复默认。 */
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
  /** 读取本机 ~/.ssh 的主机列表与默认私钥路径，不读取私钥内容 */
  'ssh.localHosts': { params: undefined; result: LocalSshHosts }
  /** 用户点击眼睛图标时取回已保存的密码或口令明文。仅限电脑窗口，网页工作台和手机不可用 */
  'target.revealSecret': { params: { id: string }; result: string }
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
  /** 只读扫描本机 Codex 与 Cursor 用过的项目目录，不读取凭据与配置 */
  'projects.scanSources': { params: undefined; result: ProjectSourceScan }
  /** 批量添加本机目录；信任选择只用于新加入的项目，已保存的项目保持不变。按传入顺序返回 */
  'projects.addLocal': {
    params: { projects: Array<{ path: string; name?: string; lastUsedAt?: number }>; trusted: boolean }
    result: Project[]
  }
  'mobile.projects.add': { params: MobileProjectAdd; result: Project }
  'mobile.projects.manage': { params: { targetId: string; id: string; path: string; action: MobileProjectAction }; result: void }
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
  /** 授予或收回某台设备在浏览器使用完整工作台的权限 */
  'mobile.setDeviceWorkbench': { params: { id: string; enabled: boolean }; result: void }
  'mobile.regenerateCert': { params: void; result: MobileRegenerateResult }
  'mobile.hubStatus': { params: void; result: HubStatus }
  'mobile.hubCertificate': { params: { host: string; port: number }; result: { fingerprint: string } }
  'mobile.hubLogin': { params: { code: string }; result: HubStatus }
  'mobile.hubDevices': { params: void; result: HubDevice[] }
  'mobile.hubSetEnabled': { params: { enabled: boolean }; result: HubStatus }
  'mobile.hubRevoke': { params: { id: string }; result: HubStatus }
  'mobile.hubLogout': { params: void; result: HubStatus }
  'mobile.hubPairingInfo': { params: void; result: HubPairingInfo }
  /** live 让后端向各节点询问在线成员，结果经 account.changed 送达 */
  'account.status': { params: { live?: boolean } | void; result: AccountStatus }
  /** 需已登录 Hub。生成账户密钥，登记本机 desktop 成员，并把本机启用为节点 */
  'account.create': { params: { autostart?: boolean }; result: AccountStatus }
  /** 登录 Hub 后调用，确认此 Hub 上没有账户时自动创建 */
  'account.autoCreate': { params: { autostart?: boolean }; result: { result: AccountAutoCreateResult } }
  /** code 为加入链接或恢复码 */
  'account.join': { params: { code: string; autostart?: boolean }; result: AccountStatus }
  /** 向账户里在线的电脑申请加入，需已登录同一个 Hub */
  'account.requestJoin': { params: void; result: AccountJoinTicket }
  /** 用户确认两边数字一致后调用，等对方允许再加入。取消、被拒绝或过期时失败 */
  'account.confirmJoin': { params: { autostart?: boolean }; result: AccountStatus }
  'account.cancelJoin': { params: void; result: void }
  /** 处理其他设备的加入申请 */
  'account.answerJoin': { params: { id: string; allow: boolean }; result: AccountStatus }
  /** 停用本机节点，删除本机保存的密钥 */
  'account.leave': { params: void; result: AccountStatus }
  /** 以下几项需要账户密钥，账户里的每台电脑都有 */
  'account.recoveryCode': { params: void; result: { code: string } }
  /** 24 小时内有效的单次链接。没用过的继续返回同一份，renew 时作废重来 */
  'account.invite': { params: { renew?: boolean } | void; result: AccountInviteInfo }
  'account.addMachine': { params: { targetId: string; autostart?: boolean }; result: AccountStatus }
  /** 签发撤销并在 Hub 撤销设备 */
  'account.removeMember': { params: { memberId: string }; result: AccountStatus }
  /** 同一台电脑的客户端和节点一起改名，随名单同步 */
  'account.rename': { params: { memberId: string; name: string }; result: AccountStatus }
  /** 需已连接该设备。syncAll 补齐当前项目，add 按目录添加，forget 从设备的项目表清除，不影响其他电脑已添加的项目。 */
  'account.chooseProjects': { params: { memberId: string } & AccountProjectChoice; result: AccountStatus }
  'account.setAutostart': { params: { targetId: string; enabled: boolean }; result: AccountStatus }
  'settings.get': { params: void; result: AppSettings }
  'settings.save': { params: AppSettingsPatch; result: AppSettings }
  /** 配置明细：传 text 时读取配置文件，省略时读取这台电脑的当前配置 */
  'config.describe': { params: { text?: string; preferences?: Record<string, string> }; result: ConfigOverview }
  'config.export': { params: ConfigExportParams; result: ConfigExportResult }
  'config.import': { params: ConfigImportParams; result: ConfigImportResult }
  'app.info': { params: void; result: AppInfo }
  /** 本机应用自身进程的 CPU/内存；只能由 main 的 app.getAppMetrics() 取得，经 parentPort 转发。 */
  'app.metrics': { params: void; result: AppMetrics }
}

export type BackendMethod = keyof BackendMethods
export type BackendParams<M extends BackendMethod> = BackendMethods[M]['params']
export type BackendResult<M extends BackendMethod> = BackendMethods[M]['result']

export interface BackendEvents {
  'projects.changed': { targetId: string }
  'account.changed': AccountStatus
  /** 账户可用，已配对的手机可以加入 */
  'account.ready': Record<string, never>
  'settings.access': { globalAccessModes: GlobalAccessModes }
  'settings.defaultAgents': Record<string, never>
  'target.state': TargetStateEvent
  /** 正在从目标接收较大的回包，约每秒一次。等待该目标回复的界面据此续时。 */
  'target.receiving': { targetId: string }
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
