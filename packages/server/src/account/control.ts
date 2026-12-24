// daemon 与节点网关子进程之间的私有通道（child_process IPC）。
// 账户名单、直连授权和加入请求只在这里流转，不作为 daemon RPC 暴露。
import type { AccountEnrollRequest, AccountHub, AccountHubDevice, AccountKeyRequest, AccountStatement, NodeLink, NodeStatus } from '@qn/protocol'

/** 网关连 daemon 时的客户端名：它没有界面，界面提醒不计入送达数。 */
export const NODE_GATEWAY_CLIENT = 'qingcode-next-node'

export type NodeGatewayConfig = {
  accountPublicKey: string
  memberId: string
  name: string
  hub: AccountHub
  device: AccountHubDevice
  secret: string
}

export type NodeGatewayState = {
  running: boolean
  hub: NodeStatus['hub']
  lan: string[]
  /** 正在接收事件的手机 */
  links?: NodeLink[]
  port?: number
  error?: string
}

export type NodeGatewayRequest =
  | { method: 'roster.merge'; params: { statements: AccountStatement[] } }
  /** 为 desktop 成员或 root 签发一枚直连授权 */
  | { method: 'grant'; params: { memberId: string } }
  | { method: 'enroll'; params: { request: AccountEnrollRequest | AccountKeyRequest } }
  /** 手机与直连电脑合并后的在线成员 */
  | { method: 'links'; params: Record<string, never> }

export type NodeGatewayResult = {
  'roster.merge': { statements: AccountStatement[] }
  grant: { token: string }
  enroll: unknown
  links: { links: NodeLink[] }
}

export type DaemonToGateway =
  | { t: 'init'; config: NodeGatewayConfig; statements: AccountStatement[]; prefs: unknown; port?: number }
  | { t: 'roster'; statements: AccountStatement[] }
  | { t: 'prefs'; prefs: unknown }
  | { t: 'reply'; id: number; ok: true; result: unknown }
  | { t: 'reply'; id: number; ok: false; code: string; message: string }
  | { t: 'stop' }

export type GatewayToDaemon =
  | { t: 'ready' }
  | ({ t: 'request'; id: number } & NodeGatewayRequest)
  | { t: 'state'; state: NodeGatewayState }
  | { t: 'log'; level: 'info' | 'warn'; message: string }
