import type { AgentKind } from '../shared/backendApi'
import type { BackendParams, DirectTarget, SshTarget, TargetState } from '../shared/backendApi'

export type SshPreviewEndpoint = Pick<BackendParams<'browserPreview.forward'>, 'host' | 'port'> & { localPort?: number }
export type OpenSshPreview = (endpoint: SshPreviewEndpoint, signal: AbortSignal, onDisconnect: () => void) => Promise<number>

// 后端与具体传输（本机命名管道 / SSH exec 通道）之间只依赖这组形状，便于单测替换。

export type TargetCredentials = {
  password?: string
  passphrase?: string
  /** 直连目标的授权 token */
  token?: string
  /** SSH 目标开启直连加速后的授权 token */
  directToken?: string
}

export interface TargetLink {
  viaDirect?: true
  /** 账户节点实际走的线路 */
  route?: 'lan' | 'hub'
  /** 连接的是哪一个 daemon，供重连时判断事件序号是否仍有效。 */
  server?: { pid: number; version: string; builtAt?: number }
  /** 连接可用但需要提醒用户的情况（如旧版 server 未能替换），就绪时随状态展示。 */
  notice?: string
  /** 初次部署因旧 daemon 忙而推迟，复用已校验的包再试一次。 */
  prepareUpgrade?(signal: AbortSignal): Promise<Pick<TargetLink, 'retryUpgrade' | 'notice'>>
  retryUpgrade?(signal: AbortSignal): Promise<boolean>
  openBrowserPreview?: OpenSshPreview
  /** timeoutMs 缺省用连接默认值；安装等长任务显式放宽。 */
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>
  codexSend(msg: unknown, agent?: AgentKind): void
  close(): void
}

export interface LinkHooks {
  onState(state: TargetState, detail?: string): void
  onEvent(name: string, payload: unknown): void
  onCodexRecv(seq: number | null, msg: unknown, agent: AgentKind, replay?: boolean): void
  onClose(err?: Error): void
  /** 正在接收较大的回包，供界面侧延长等待。 */
  onReceiving?(): void
}

export interface HostKeyVerifier {
  verify(host: string, port: number, fingerprint: string, interactive?: boolean): Promise<boolean>
}

/** 建立 SSH 连接所需的最小信息；连接测试只需要这些。 */
export interface SshTestContext {
  resourcesPath: string
  target: SshTarget
  credentials: TargetCredentials
  gate: HostKeyVerifier
}

/** 经 SSH 执行远端 server 子命令（开启/关闭直连等）所需的信息。 */
export interface SshRemoteContext extends SshTestContext {
  userData: string
  onState?(detail: string): void
}

export type RemoteServerCommand = readonly string[] | ((previous: Record<string, unknown> | undefined) => readonly string[] | null)

export interface SshLinkContext extends SshTestContext {
  hooks: LinkHooks
  userData: string
  appVersion: string
  signal?: AbortSignal
  startup?: boolean
  forceReplace?: boolean
  replaceWhenIdle?: boolean
  preferRunning?: boolean
}

export interface DirectLinkContext {
  target: DirectTarget
  token: string
  hooks: LinkHooks
  appVersion: string
  /** 缺省 10s；SSH 目标试直连时用更短的值以便尽快回退 */
  connectTimeoutMs?: number
  signal?: AbortSignal
}

export interface LocalLinkContext {
  hooks: LinkHooks
  electronPath: string
  serverScript: string
  appVersion: string
  signal?: AbortSignal
  forceReplace?: boolean
}

export type LinkFactory<C> = (context: C) => Promise<TargetLink>

export type BackendEmit = (name: string, payload: unknown) => void
