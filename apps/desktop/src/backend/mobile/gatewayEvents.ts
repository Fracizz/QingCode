import type { IncomingMessage, ServerResponse } from 'node:http'
import { clientIp } from './gatewayHttp'
import type { DeviceStore } from './pairing'

export const EVENT_HEARTBEAT_MS = 20_000
export type GatewayEvent = { name: string; payload?: unknown }

type EventClient = {
  deviceId: string
  webOrigin?: string
  ip: string
  res: ServerResponse
  timer: ReturnType<typeof setInterval> | null
  closed: boolean
  pending: boolean
  replyLifetime: AbortController
}

export class MobileEventStreams {
  private readonly eventClients = new Set<EventClient>()

  constructor(
    private readonly devices: Pick<DeviceStore, 'touch'>,
    private readonly now: () => number,
    private readonly heartbeatMs: number,
    private readonly onDeviceClosed: (deviceId: string) => void,
  ) {}

  open(req: IncomingMessage, res: ServerResponse, deviceId: string, webOrigin?: string): void {
    const existing = [...this.eventClients].find((client) => client.deviceId === deviceId)
    const client: EventClient = {
      deviceId,
      ...(webOrigin ? { webOrigin } : {}),
      ip: clientIp(req),
      res,
      timer: null,
      closed: false,
      pending: false,
      replyLifetime: existing?.replyLifetime ?? new AbortController(),
    }
    this.eventClients.add(client)
    const cleanup = () => this.closeClient(client)
    req.on('close', cleanup)
    res.on('close', cleanup)
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8')
    res.setHeader('Cache-Control', webOrigin ? 'no-store, no-transform' : 'no-cache, no-transform')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    res.flushHeaders()
    this.writeEvent(client, { name: 'ping' })
    if (!client.closed && this.heartbeatMs > 0) {
      const timer = setInterval(() => void this.heartbeat(client), this.heartbeatMs)
      timer.unref?.()
      client.timer = timer
    }
  }

  replySignal(deviceId: string): AbortSignal {
    const client = [...this.eventClients].find((candidate) => candidate.deviceId === deviceId)
    // 独立 signal 允许同一设备并行等待多条回复。
    return client ? AbortSignal.any([client.replyLifetime.signal]) : AbortSignal.abort()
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
    for (const client of [...this.eventClients]) {
      if (deviceId !== undefined && client.deviceId !== deviceId) continue
      if (maxPendingBytes !== undefined && client.res.writableLength > maxPendingBytes) this.closeClient(client)
      else this.writeEvent(client, event)
    }
  }

  private writeEvent(client: EventClient, event: GatewayEvent): void {
    if (client.closed || client.res.writableEnded) {
      this.closeClient(client)
      return
    }
    let line: string
    try {
      line = `${JSON.stringify(event)}\n`
    } catch {
      line = `${JSON.stringify({ name: 'event.error', payload: { message: '事件无法序列化' } })}\n`
    }
    try {
      client.res.write(line)
    } catch {
      this.closeClient(client)
    }
  }

  private closeClient(client: EventClient, lastEvent?: GatewayEvent): void {
    if (client.closed) return
    if (lastEvent && !client.res.writableEnded) {
      try {
        client.res.write(`${JSON.stringify(lastEvent)}\n`)
      } catch {
        // 连接可能已断开。
      }
    }
    client.closed = true
    if (client.timer) clearInterval(client.timer)
    client.timer = null
    this.eventClients.delete(client)
    if (![...this.eventClients].some((candidate) => candidate.deviceId === client.deviceId)) {
      client.replyLifetime.abort()
      this.onDeviceClosed(client.deviceId)
    }
    try {
      if (!client.res.writableEnded) client.res.end()
    } catch {
      // 连接可能已断开。
    }
  }

  closeAll(): void {
    for (const client of [...this.eventClients]) this.closeClient(client)
  }
}
