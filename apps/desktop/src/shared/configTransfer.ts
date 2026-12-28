// 配置导出与导入（「设置 → 导入与导出」）的线协议类型。文件格式见 backend/configTransfer/configFile.ts。

export const CONFIG_SECTIONS = ['connections', 'projects', 'mobile', 'settings', 'preferences', 'usage'] as const
export type ConfigSection = (typeof CONFIG_SECTIONS)[number]

/** 加密口令的最短长度，两端共用。 */
export const MIN_CONFIG_PASSWORD_LENGTH = 8
/** 配置文件大小上限，主要由用量报表占用。 */
export const MAX_CONFIG_FILE_BYTES = 32 * 1024 * 1024

/** main 读取所选文件的结果 */
export type PickedConfigFile = { name: string; text: string } | { name: string; tooLarge: true }

/** 已存在的连接、项目、密码和用量报表：保留现有，或以文件为准。 */
export type ConfigConflict = 'skip' | 'replace'

export type ConfigConnectionInfo = {
  id: string
  kind: 'ssh' | 'direct'
  name: string
  note?: string
  /** SSH 为 user@host:port，直连为 host:port */
  address: string
  auth?: 'password' | 'key' | 'agent'
  keyPath?: string
  /** 仅导出前的明细附带：这台电脑上保存了它的密码、口令或令牌 */
  hasSecret?: boolean
  /** 这台电脑上已有同一连接 */
  exists: boolean
}

export type ConfigProjectInfo = {
  id: string
  name: string
  path: string
  targetId: string
  trusted: boolean
  hidden: boolean
  group: boolean
  extraDirs: number
  exists: boolean
}

export type ConfigMobileInfo = {
  enabled: boolean
  terminalEnabled: boolean
  webOrigin?: string
  webHttpEnabled: boolean
  port: number
  publicAddresses: string[]
  /** 以下仅供查看，导入时不恢复：设备授权、证书和 Hub 登录都属于原电脑 */
  fingerprint?: string
  devices: Array<{ name: string; pairedAt: number; lastSeenAt: number }>
  hub?: { endpoint: string; enabled: boolean }
}

/** 配置的明细；不含任何密码、令牌或私钥内容。 */
export type ConfigOverview = {
  exportedAt: number
  appVersion: string
  platform: string
  computer: string
  sections: ConfigSection[]
  connections: ConfigConnectionInfo[]
  hostKeys: number
  projects: ConfigProjectInfo[]
  mobile?: ConfigMobileInfo
  /** 应用设置里按目标保存了 Agent 偏好的目标数 */
  agentTargets: number
  preferences: number
  usageReports: number
  /** 已保存的密码、口令和令牌数量。文件中为加密保存的数量 */
  secrets: number
}

export type ConfigExportParams = {
  sections: ConfigSection[]
  /** 只导出这些连接，主机指纹、密码、按目标保存的设置和用量报表随之筛选；省略则全部导出 */
  connectionIds?: string[]
  /** 只导出这些项目；省略则全部导出 */
  projectIds?: string[]
  /** 传入时用它加密导出已保存的密码；省略则不导出 */
  password?: string
  /** 界面偏好只存在渲染进程的 localStorage，由渲染进程收集 */
  preferences?: Record<string, string>
}

export type ConfigIssue = { kind: ConfigSection | 'hostKey' | 'secret'; name: string; reason: string }

export type ConfigExportResult = { text: string; overview: ConfigOverview; skipped: ConfigIssue[] }

export type ConfigImportParams = {
  text: string
  sections: ConfigSection[]
  conflict: ConfigConflict
  /** 沿用文件里的项目信任、Agent 权限与程序路径；关闭时新项目均为未信任 */
  keepTrust: boolean
  /** 文件含加密密码时传入才会导入密码 */
  password?: string
}

export type ConfigImportCount = { added: number; updated: number; kept: number }

export type ConfigImportResult = {
  connections: ConfigImportCount
  projects: ConfigImportCount
  usage: ConfigImportCount
  hostKeys: number
  secrets: number
  /** 已应用的整份设置 */
  applied: Array<'settings' | 'mobile'>
  skipped: ConfigIssue[]
  /** 由渲染进程写回 localStorage；其中的连接与项目 id 需按下面两张表换算 */
  preferences?: Record<string, string>
  targetIds: Record<string, string>
  projectIds: Record<string, string>
}
