// 账户节点网关的运行体：连本机 daemon，开 TLS 监听和 Hub 中继，直连协议原样转给 daemon。
import net from 'node:net'
import { networkInterfaces } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { TLSSocket } from 'node:tls'
import { ACCOUNT_DIRECT_ALPN, ACCOUNT_NODE_PORT, type AccountStatement } from '@qn/protocol'
import { NODE_GATEWAY_CLIENT, type NodeGatewayConfig, type NodeGatewayRequest, type NodeGatewayResult, type NodeGatewayState } from '../../../../../packages/server/src/account/control'
import { loadOrCreateCert } from '../../../../../packages/server/src/direct/listener'
import { SocketStream } from '../../../../../packages/server/src/socketStream'
import { MobileGateway } from '../mobile/gateway'
import { HubClient, HubError } from '../mobile/hubClient'
import { runHubRelay } from '../mobile/hubRelay'
import { isHubLanAddress } from '../mobile/hubService'
import { DeviceStore } from '../mobile/pairing'
import { lanAddressesFromInterfaces } from '../mobile/settings'
import { ServerClient } from '../serverClient'
import { sanitizeAppSettings } from '../settings/appSettings'
import { AccountRoutes } from './accountRoutes'
import { createNodeRouter, type NodeDaemon } from './router'

export type NodeGatewayOptions = {
  stateDir: string
  version: string
  /** daemon 的本机 IPC 地址与主 token */
  endpoint: string
  token: string
  config: NodeGatewayConfig
  statements: AccountStatement[]
  prefs: unknown
  /** 上次使用的端口 */
  port?: number
  /** 测试用：固定监听地址，端口 0 表示任意空闲端口。 */
  listen?: { host: string; port: number }
  request<M extends NodeGatewayRequest['method']>(
    method: M, params: Extract<NodeGatewayRequest, { method: M }>['params'],
  ): Promise<NodeGatewayResult[M]>
  state(state: NodeGatewayState): void
  log(level: 'info' | 'warn', message: string): void
  /** daemon 连接断开，进程应当退出。 */
  closed(): void
}

const DIRECT_LIMIT = 64
/** 直连须在此时间内完成握手，避免空连接占位。 */
const DIRECT_HELLO_TIMEOUT_MS = 15_000
const PORT_RETRY_MS = 250
const PORT_RETRIES = 8

export async function startNodeGateway(options: NodeGatewayOptions) {
  const { config } = options
  const nodeDir = path.join(options.stateDir, 'node')
  const certificate = await loadOrCreateCert(options.stateDir)
  let prefs = options.prefs
  let closing = false

  let onEvent: (name: string, payload: unknown) => void = () => undefined
  let onCodex: (seq: number | null, msg: unknown, agent: string, replay?: boolean) => void = () => undefined
  const socket = net.createConnection({ path: options.endpoint })
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject)
    socket.once('connect', () => {
      socket.off('error', reject)
      resolve()
    })
  })
  const client = await ServerClient.connect({
    stream: new SocketStream(socket),
    token: options.token,
    clientName: NODE_GATEWAY_CLIENT,
    clientVersion: options.version,
    requestTimeoutMs: 60_000,
    handlers: {
      onEvent: (name, payload) => onEvent(name, payload),
      onCodexRecv: (seq, msg, agent, replay) => onCodex(seq, msg, agent, replay),
      onClose: () => { if (!closing) options.closed() },
    },
  })
  const daemon: NodeDaemon = {
    request: (method, params, timeoutMs) => client.request(method, params, timeoutMs),
    codexSend: (msg, agent) => client.codexSend(msg, agent),
  }
  const router = createNodeRouter({ daemon, directory: nodeDir, name: config.name, prefs: () => prefs })
  onEvent = (name, payload) => {
    if (name === 'node.projects.changed') router.emit('projects.changed', { targetId: 'local' })
    else router.emit('server.evt', { targetId: 'local', name, payload })
  }
  onCodex = (seq, msg, agent, replay) => router.emit('codex.recv', {
    targetId: 'local', agent: agent === 'claude' || agent === 'pi' ? agent : 'codex', seq, msg, ...(replay ? { replay: true as const } : {}),
  })

  const devices = new DeviceStore(path.join(nodeDir, 'devices.json'))
  let port = 0
  let lan: string[] = []
  const refreshLan = (): string[] => {
    lan = options.listen && options.listen.host !== '0.0.0.0'
      ? [`${options.listen.host}:${port}`]
      : lanAddressesFromInterfaces(networkInterfaces(), port).filter(isHubLanAddress)
    return lan
  }
  let hubState: NodeGatewayState['hub'] = 'connecting'
  let hubError: string | undefined
  let running = false
  const report = (): void => options.state({
    running, hub: hubState, lan: running ? refreshLan() : [],
    links: (gateway?.connectedDevices() ?? []).map(({ deviceId, hub }) => ({ memberId: deviceId, via: hub ? 'hub' as const : 'lan' as const })),
    ...(port ? { port } : {}), ...(hubError ? { error: hubError } : {}),
  })

  let gateway: MobileGateway | undefined
  const routes = new AccountRoutes({
    accountPublicKey: config.accountPublicKey,
    memberId: config.memberId,
    name: config.name,
    fingerprint: certificate.fingerprint,
    devices,
    statements: options.statements,
    lan: refreshLan,
    merge: async (statements) => (await options.request('roster.merge', { statements })).statements,
    grant: async (memberId) => (await options.request('grant', { memberId })).token,
    enroll: (request) => options.request('enroll', { request }),
    links: async () => (await options.request('links', {})).links,
    disconnect: (id) => gateway?.disconnectDevice(id),
  })
  // 停机期间到达的撤销在开放监听前生效。
  await routes.apply(options.statements)
  let roster = JSON.stringify(options.statements)

  const pipes = new Set<TLSSocket>()
  const pipeToDaemon = (secure: TLSSocket): boolean => {
    if (secure.alpnProtocol !== ACCOUNT_DIRECT_ALPN) return false
    if (pipes.size >= DIRECT_LIMIT) {
      secure.destroy()
      return true
    }
    pipes.add(secure)
    secure.setNoDelay(true)
    secure.setKeepAlive(true, 30_000)
    const upstream = net.createConnection({ path: options.endpoint })
    const close = (): void => {
      clearTimeout(timer)
      pipes.delete(secure)
      secure.destroy()
      upstream.destroy()
    }
    const timer = setTimeout(close, DIRECT_HELLO_TIMEOUT_MS)
    // daemon 只有收到 hello 后才发数据。
    upstream.once('data', () => clearTimeout(timer))
    upstream.on('error', close).on('close', close)
    secure.on('error', close).on('close', close)
    secure.pipe(upstream)
    upstream.pipe(secure)
    return true
  }

  gateway = new MobileGateway({
    router,
    devices,
    getPairingCode: async () => null,
    desktopName: config.name,
    version: options.version,
    operationDirectory: path.join(nodeDir, 'operations'),
    ...(options.listen ? { bindHost: options.listen.host } : {}),
    extension: {
      handle: (req, res, route) => routes.handle(req, res, route),
      probe: () => routes.probe(),
      connectionsChanged: () => { if (running) report() },
      alpnProtocols: ['http/1.1', ACCOUNT_DIRECT_ALPN],
      takeSecureSocket: pipeToDaemon,
    },
  })

  const applySettings = (): void => {
    // 手机终端与电脑端一样默认关闭，由电脑下发开关。
    const raw = prefs as { terminalEnabled?: unknown } | null
    gateway?.setTerminalEnabled(raw?.terminalEnabled === true)
  }
  applySettings()

  const listen = async (): Promise<void> => {
    const preferred = options.listen ? [options.listen.port]
      : [...new Set([options.port ?? ACCOUNT_NODE_PORT, ACCOUNT_NODE_PORT, 0])]
    for (const [index, candidate] of preferred.entries()) {
      // 升级时旧网关可能还没释放端口，先对首选端口稍等片刻。
      for (let attempt = 0; ; attempt++) {
        try {
          await gateway!.start(candidate, certificate)
          port = gateway!.boundPort ?? candidate
          return
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' && (error as NodeJS.ErrnoException).code !== 'EACCES') throw error
          if (index === 0 && attempt < PORT_RETRIES) {
            await delay(PORT_RETRY_MS)
            continue
          }
          break
        }
      }
    }
    throw new Error('没有可用的监听端口')
  }
  await listen()
  running = true

  const relay = new AbortController()
  const hubPort = await gateway.openHubListener(certificate, {
    ...config.device, name: config.name, fingerprint: certificate.fingerprint, online: true, lastSeenAt: 0, bytes: 0,
  })
  const hub = new HubClient(config.hub, 'node')
  report()
  void runHubRelay(relay.signal, {
    prepare: async () => ({ client: hub, secret: config.secret, port: hubPort }),
    online: () => {
      if (hubState === 'online') return
      hubState = 'online'
      hubError = undefined
      report()
    },
    offline: (error) => {
      hubState = 'offline'
      hubError = error instanceof HubError ? error.message : '无法启动 Hub 中继。'
      report()
    },
    denied: async () => {
      hubState = 'revoked'
      hubError = 'Hub 拒绝了这个节点的访问，请在电脑上重新添加'
      report()
    },
  }).catch((error: unknown) => options.log('warn', `Hub 中继停止: ${error instanceof Error ? error.message : String(error)}`)) // i18n-ignore: 仅进日志

  return {
    get port() { return port },
    async applyRoster(statements: AccountStatement[]): Promise<void> {
      const changed = JSON.stringify(statements) !== roster
      roster = JSON.stringify(statements)
      await routes.apply(statements)
      // 正连着的手机据此重新读取名单，及时看到改名和新设备。
      if (changed) router.emit('account.ready', {})
    },
    setPrefs(value: unknown): void {
      const previous = sanitizeAppSettings(prefs ?? {})
      prefs = value
      applySettings()
      const next = sanitizeAppSettings(prefs ?? {})
      if (JSON.stringify(next.general.globalAccessModes) !== JSON.stringify(previous.general.globalAccessModes)) {
        router.emit('settings.access', { globalAccessModes: next.general.globalAccessModes })
      }
      if (JSON.stringify(next) !== JSON.stringify(previous)) router.emit('settings.defaultAgents', {})
    },
    async stop(): Promise<void> {
      closing = true
      relay.abort()
      for (const pipe of pipes) pipe.destroy()
      await gateway!.closeHubListener()
      await gateway!.stop()
      client.close()
    },
  }
}
