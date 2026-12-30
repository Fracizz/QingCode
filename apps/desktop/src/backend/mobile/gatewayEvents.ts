import type { IncomingMessage, ServerResponse } from 'node:http'
import { once } from 'node:events'
import type { Writable } from 'node:stream'
import { constants, createGzip } from 'node:zlib'
import { MAX_FRAME_BYTES, type JsonRpcId } from '@qn/protocol'
import { GZIP_LEVEL, acceptsGzip, clientIp, isHubRequest } from './gatewayHttp'
import { MobileTraffic, countResponse } from './gatewayTraffic'
import type { DeviceStore } from './pairing'

export const EVENT_HEARTBEAT_MS = 20_000
const MAX_PENDING_EVENT_BYTES = 2 * 1024 * 1024
/** Android 后台服务的保活流只用来检测断线，收到的业务事件都会丢弃，因此只发心跳。 */
const KEEPALIVE_CLIENT = 'keepalive'
export type GatewayEvent = { name: string; payload?: unknown }

export function replayStreamKey(targetId: unknown, agent: unknown): string {
  return JSON.stringify([targetId, agent === 'claude' || agent === 'pi' ? agent : 'codex'])
}

export function eventClientId(req: IncomingMessage): string | undefined {
  const id = req.headers['x-qingcode-event-client']
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : undefined
}

type DeferredEvents = { items: Array<{ seq: number; line: string; bytes: number }> }

type EventClient = {
  deviceId: string
  eventClient: string | undefined
  webOrigin?: string
  ip: string
  hub: boolean
  res: ServerResponse
  /** 事件写入口：响应本身，或接到响应上的压缩流。 */
  out: Writable
  timer: ReturnType<typeof setInterval> | null
  closed: boolean
  pending: boolean
  replyLifetime: AbortController
  lifetime: AbortController
  replays: Map<string, DeferredEvents>
  deferredBytes: number
  largeWriteLimit: number
  drain: Promise<unknown> | undefined
}

export class MobileEventStreams {
  readonly traffic = new MobileTraffic()
  private readonly eventClients = new Set<EventClient>()

  constructor(
    private readonly devices: Pick<DeviceStore, 'touch'>,
    private readonly now: () => number,
    private readonly heartbeatMs: number,
    private readonly onDeviceClosed: (deviceId: string) => void,
    private readonly onChanged: () => void = () => undefined,
  ) {}

  open(req: IncomingMessage, res: ServerResponse, deviceId: string, webOrigin?: string): void {
    const existing = [...this.eventClients].find((client) => client.deviceId === deviceId)
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8')
    res.setHeader('Cache-Control', webOrigin ? 'no-store, no-transform' : 'no-cache, no-transform')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    const hub = isHubRequest(req)
    this.traffic.track(deviceId, res, hub, 'events')
    res.setHeader('X-QingCode-Link-Route', hub ? 'hub' : 'lan')
    const client: EventClient = {
      deviceId,
      eventClient: eventClientId(req),
      ...(webOrigin ? { webOrigin } : {}),
      ip: clientIp(req),
      hub,
      res,
      out: this.eventOutput(req, res, webOrigin),
      timer: null,
      closed: false,
      pending: false,
      replyLifetime: existing?.replyLifetime ?? new AbortController(),
      lifetime: new AbortController(),
      replays: new Map(),
      deferredBytes: 0,
      largeWriteLimit: 0,
      drain: undefined,
    }
    this.eventClients.add(client)
    this.onChanged()
    const cleanup = () => this.closeClient(client)
    req.on('close', cleanup)
    res.on('close', cleanup)
    res.flushHeaders()
    this.writeEvent(client, { name: 'ping' })
    if (!client.closed && this.heartbeatMs > 0) {
      const timer = setInterval(() => void this.heartbeat(client), this.heartbeatMs)
      timer.unref?.()
      client.timer = timer
    }
  }

  private eventOutput(req: IncomingMessage, res: ServerResponse, webOrigin: string | undefined): Writable {
    // 部分浏览器会攒够一段才交出解压后的流，网页版保持明文，避免实时输出变得一顿一顿。
    if (webOrigin || !acceptsGzip(req.headers['accept-encoding'])) return res
    res.setHeader('Content-Encoding', 'gzip')
    // 每行写完立即冲刷，手机不用等后续事件就能解出这一行。
    const gzip = createGzip({ level: GZIP_LEVEL, flush: constants.Z_SYNC_FLUSH })
    gzip.on('error', () => res.destroy())
    res.once('close', () => gzip.destroy())
    gzip.pipe(res)
    gzip.on('data', (chunk: Buffer) => countResponse(res, chunk.length))
    return gzip
  }

  private replayClient(deviceId: string, eventClient: string | undefined): EventClient | undefined {
    return [...this.eventClients].findLast((client) => client.deviceId === deviceId && client.eventClient === eventClient)
  }

  streamSignal(deviceId: string, eventClient: string | undefined): AbortSignal | undefined {
    return this.replayClient(deviceId, eventClient)?.lifetime.signal
  }

  /** 回放占用这台设备的当前流，其余设备和其它 Agent 继续接收实时事件。 */
  async replay<T extends { instance?: string; sinceSeq?: number; lastSeq: number; truncated: boolean; accessModes: boolean; pendingInteractionIds?: JsonRpcId[] }>(
    deviceId: string, eventClient: string | undefined, targetId: string, agent: string,
    run: (send: (event: GatewayEvent) => Promise<void>, signal: AbortSignal) => Promise<T | null>,
  ): Promise<T | null> {
    const client = this.replayClient(deviceId, eventClient)
    if (!client) return null
    const signal = client.lifetime.signal
    const key = replayStreamKey(targetId, agent)
    if (client.replays.has(key)) throw new Error('已有该 Agent 的事件回放')
    const deferred: DeferredEvents = { items: [] }
    client.replays.set(key, deferred)
    let sent = false
    const waitWritable = async () => {
      while (client.out.writableNeedDrain) {
        client.drain ??= once(client.out, 'drain', { signal }).finally(() => { client.drain = undefined })
        await client.drain
      }
      signal.throwIfAborted()
    }
    const sendLine = async (line: string) => {
      signal.throwIfAborted()
      // 等待时其它 Agent 也可能写到同一条流，恢复后要重新检查。
      while (client.out.writableNeedDrain) await waitWritable()
      this.writeBody(client, line)
      sent = true
    }
    let offset = 0
    try {
      const result = await run((event) => sendLine(this.serialize(event)), signal)
      // 实时事件可能与快照重叠。只保留快照之后的事件，按抵达顺序接回。
      for (;;) {
        while (offset < deferred.items.length) {
          const item = deferred.items[offset]!
          if (!result || item.seq > result.lastSeq) await sendLine(item.line)
          client.deferredBytes -= item.bytes
          offset++
          if (offset >= 64) {
            deferred.items.splice(0, offset)
            offset = 0
          }
        }
        if (!result || !client.out.writableNeedDrain) break
        await waitWritable()
      }
      if (result) {
        // 写分隔事件和恢复实时广播之间不能让出事件循环。
        signal.throwIfAborted()
        const { lastSeq, truncated, accessModes, pendingInteractionIds } = result
        // 带上接入结果：慢网下 HTTP 回包可能先超时，手机仍能凭这条事件完成接入。
        this.writeEvent(client, { name: 'mobile.replay.complete', payload: {
          targetId, agent, lastSeq, truncated, accessModes, pendingInteractionIds, instance: result.instance, sinceSeq: result.sinceSeq,
        } })
      }
      return result
    } catch (error) {
      if (sent || deferred.items.length) this.closeClient(client, undefined, true)
      throw error
    } finally {
      client.replays.delete(key)
      for (const item of deferred.items.slice(offset)) client.deferredBytes -= item.bytes
    }
  }

  replySignal(deviceId: string): AbortSignal {
    const client = [...this.eventClients].find((candidate) => candidate.deviceId === deviceId)
    // 独立 signal 允许同一设备并行等待多条回复。
    return client ? AbortSignal.any([client.replyLifetime.signal]) : AbortSignal.abort()
  }

  /** 每台设备一条，有任一条直连就算直连。 */
  connected(): Array<{ deviceId: string; hub: boolean }> {
    const devices = new Map<string, boolean>()
    for (const { deviceId, hub } of this.eventClients) devices.set(deviceId, hub && (devices.get(deviceId) ?? true))
    return [...devices].map(([deviceId, hub]) => ({ deviceId, hub }))
  }

  isConnected(deviceId: string): boolean {
    return [...this.eventClients].some((client) => client.deviceId === deviceId)
  }

  closeDevice(deviceId: string): void {
    for (const client of [...this.eventClients]) {
      if (client.deviceId === deviceId) this.closeClient(client)
    }
  }

  closeBrowser(origin: string): void {
    for (const client of [...this.eventClients]) {
      if (client.webOrigin === origin) this.closeClient(client)
    }
  }

  private async heartbeat(client: EventClient): Promise<void> {
    if (client.closed || client.pending) return
    client.pending = true
    try {
      const stillPaired = await this.devices
        .touch(client.deviceId, client.ip, this.now())
        .catch(() => false)
      if (!stillPaired) {
        this.closeClient(client, { name: 'unauthorized', payload: { message: '设备已被撤销' } })
        return
      }
      this.writeEvent(client, { name: 'ping' })
    } finally {
      client.pending = false
    }
  }

  broadcast(event: GatewayEvent, deviceId?: string, maxPendingBytes?: number): void {
    const line = this.serialize(event)
    const bytes = Buffer.byteLength(line)
    const recv = event.name === 'codex.recv' ? event.payload as { seq?: unknown; targetId?: unknown; agent?: unknown } | undefined : undefined
    const key = typeof recv?.seq === 'number' && typeof recv.targetId === 'string' ? replayStreamKey(recv.targetId, recv.agent) : undefined
    for (const client of [...this.eventClients]) {
      if (client.eventClient === KEEPALIVE_CLIENT || (deviceId !== undefined && client.deviceId !== deviceId)) continue
      const deferred = key ? client.replays.get(key) : undefined
      if (deferred) {
        if (client.deferredBytes > 0 && client.deferredBytes + bytes > MAX_PENDING_EVENT_BYTES) this.closeClient(client, undefined, true)
        else {
          deferred.items.push({ seq: recv!.seq as number, line, bytes })
          client.deferredBytes += bytes
        }
      } else this.writeLine(client, line, bytes, maxPendingBytes ?? MAX_PENDING_EVENT_BYTES)
    }
  }

  private writeEvent(client: EventClient, event: GatewayEvent): void {
    const line = this.serialize(event)
    this.writeLine(client, line, Buffer.byteLength(line), MAX_PENDING_EVENT_BYTES)
  }

  private serialize(event: GatewayEvent): string {
    try {
      return `${JSON.stringify(event)}\n`
    } catch {
      return `${JSON.stringify({ name: 'event.error', payload: { message: '事件无法序列化' } })}\n`
    }
  }

  private writeBody(client: EventClient, line: string): void {
    if (client.out === client.res) countResponse(client.res, Buffer.byteLength(line))
    client.out.write(line)
  }

  private writeLine(client: EventClient, line: string, bytes: number, limit: number): void {
    if (client.closed || client.out.writableEnded) {
      this.closeClient(client)
      return
    }
    // 单条合法大事件可独占写缓冲。遇到持续积压时关闭慢流，由手机从实收游标恢复。
    const pending = client.out.writableLength
    if (pending <= limit) client.largeWriteLimit = 0
    // 大历史回包仍可独占流，外加一个普通事件缓冲额度。
    if (limit === MAX_PENDING_EVENT_BYTES && bytes > limit && pending <= 64 * 1024) {
      client.largeWriteLimit = Math.min(MAX_FRAME_BYTES + limit + 4096, pending + bytes + limit)
    }
    if (pending + bytes > Math.max(limit, client.largeWriteLimit)) {
      this.closeClient(client, undefined, true)
      return
    }
    try {
      this.writeBody(client, line)
    } catch {
      this.closeClient(client)
    }
  }

  private closeClient(client: EventClient, lastEvent?: GatewayEvent, abort = false): void {
    if (client.closed) return
    if (lastEvent && !client.out.writableEnded) {
      try {
        this.writeBody(client, this.serialize(lastEvent))
      } catch {
        // 连接可能已断开。
      }
    }
    client.closed = true
    if (client.timer) clearInterval(client.timer)
    client.timer = null
    this.eventClients.delete(client)
    this.onChanged()
    client.lifetime.abort()
    if (![...this.eventClients].some((candidate) => candidate.deviceId === client.deviceId)) {
      client.replyLifetime.abort()
      this.onDeviceClosed(client.deviceId)
    }
    try {
      if (abort) client.res.destroy()
      else if (!client.out.writableEnded) client.out.end()
    } catch {
      // 连接可能已断开。
    }
  }

  closeAll(): void {
    for (const client of [...this.eventClients]) this.closeClient(client)
  }
}
