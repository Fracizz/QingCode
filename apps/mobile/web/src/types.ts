// 与电脑 backend 的线协议形状保持一致（复制自 apps/desktop/src/shared/backendApi.ts，不跨包 import）。

import type { AgentKind } from '@qn/codex-client'

export type { AgentKind }

export type SshAuth =
  | { kind: 'password' }
  | { kind: 'key'; keyPath: string }
  | { kind: 'agent' }

export type SshTarget = {
  id: string
  kind: 'ssh'
  name: string
  host: string
  port: number
  username: string
  auth: SshAuth
  enabled?: boolean
  /** 仅 targets.list 附带：电脑上是否已保存可用的密码/口令（只有布尔值，明文不出电脑） */
  hasSavedSecret?: boolean
}

export type LocalTarget = { id: 'local'; kind: 'local'; name: string; enabled?: boolean }
export type DirectTarget = { id: string; kind: 'direct'; name: string; host: string; port: number; enabled?: boolean }
export type Target = LocalTarget | SshTarget | DirectTarget

export type { TargetState, TargetStateEvent } from '@qn/codex-client'

export type Project = {
  id: string
  targetId: string
  name: string
  path: string
  lastOpenedAt: number
  trusted?: boolean
}

export type CodexRecvEvent = {
  targetId: string
  seq: number | null
  msg: unknown
  agent?: AgentKind
}

export type ServerEvtEvent = { targetId: string; name: string; payload: unknown }

/** 手机网关 /events 的 NDJSON 每行是一条事件。 */
export type GatewayEvent = { name: string; payload?: unknown }

export type FsEntry = { name: string; kind: 'dir' | 'file' | 'symlink' }
export type FsListResult = { path: string; entries: FsEntry[] }

export type Connection = {
  id: string
  name: string
  host: string
  port: number
  fp: string
  token?: string
  desktopName: string
  createdAt: number
  pairingId?: string
  lan?: string
  /** 账户节点的成员 id。此类连接由账户名单维护，token 留空，访问时由账户登录取得 */
  accountNode?: string
  /** 单独配对的电脑对应哪个账户节点，由电脑告知。有值时与该节点合并成一台设备显示 */
  linkedNode?: string
  /** 网页版能否打开桌面界面。insecure 表示已授权但当前地址没有加密；电脑版本较旧时缺省。 */
  /** The active computer on a shared Hub, distinct from the browser session ID. */
  hubDeviceId?: string
  workbench?: 'ready' | 'insecure' | 'denied'
}

export type ConnectionStatus = 'unknown' | 'checking' | 'online' | 'offline' | 'mismatch'

export type ProbeResult = {
  fingerprint: string
  name: string
  version: string
  desktopName?: string
  protocol?: number
  /** 已建连接上的单次往返耗时，不含握手 */
  rttMs?: number
}

export type PairResult = { token: string; desktopName: string }

export type ConnectionDraft = {
  name: string
  host: string
  port: number
  fp: string
  code: string
  lan?: string
}

export type Credentials = { password?: string; passphrase?: string; remember?: boolean }
