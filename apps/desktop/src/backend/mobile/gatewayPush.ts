import {
  createCipheriv, createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign, type KeyObject,
} from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { MAX_REQUEST_BYTES, readJsonBody, sendError, sendJson } from './gatewayHttp'
import { isRecord } from './gatewayPolicy'

const PUSH_TTL = 5 * 60
const PUSH_TIMEOUT = 10_000
const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval',
  'item/tool/requestUserInput', 'mcpServer/elicitation/request', 'execCommandApproval', 'applyPatchApproval',
])

type PushSubscription = { endpoint: string; p256dh: string; auth: string }
type PushWatch = { targetId: string; agent: 'codex' | 'claude' | 'pi'; threadId: string }
type PushDevice = { origin: string; subscription: PushSubscription; language: 'zh' | 'en'; watch?: PushWatch }
type PushState = { privateKey: KeyObject; devices: Map<string, PushDevice> }
type PushEvent = { watch: PushWatch; kind: 'turn-completed' | 'approval'; id: string }

export type MobileWebPushOptions = {
  directory?: string
  now?: () => number
  isPaired: (deviceId: string) => boolean | Promise<boolean>
  send?: typeof fetch
}

export function webPushEndpoint(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 2048) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || url.pathname === '/') return null
    const hostname = url.hostname
    // Apple、Chromium 和 Firefox 的推送服务是唯一允许的出站目标，即使是已配对客户端也不能指定其他地址。
    if (hostname.endsWith('.push.apple.com') || hostname === 'fcm.googleapis.com' || hostname === 'updates.push.services.mozilla.com') return url
  } catch {
    // 无效订阅由上层拒绝。
  }
  return null
}

function decodeKey(value: unknown, size: number): Buffer | null {
  if (typeof value !== 'string' || value.length !== Math.ceil(size * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(value)) return null
  const bytes = Buffer.from(value, 'base64url')
  return bytes.length === size && bytes.toString('base64url') === value ? bytes : null
}

function parseSubscription(value: unknown): PushSubscription | null {
  if (!isRecord(value) || !isRecord(value.keys)) return null
  const endpoint = webPushEndpoint(value.endpoint)
  const p256dh = decodeKey(value.keys.p256dh, 65)
  const auth = decodeKey(value.keys.auth, 16)
  if (!endpoint || !p256dh || p256dh[0] !== 4 || !auth) return null
  try {
    // 验证浏览器提交的点确实在 P-256 曲线上，避免到推送时才失败。
    const check = createECDH('prime256v1')
    check.generateKeys()
    check.computeSecret(p256dh)
  } catch {
    return null
  }
  return { endpoint: endpoint.href, p256dh: p256dh.toString('base64url'), auth: auth.toString('base64url') }
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value)
}

function parseWatch(value: unknown): PushWatch | null {
  if (!isRecord(value) || !identifier(value.targetId) || !identifier(value.threadId)) return null
  const agent = value.agent
  if (agent !== 'codex' && agent !== 'claude' && agent !== 'pi') return null
  return { targetId: value.targetId, threadId: value.threadId, agent }
}

function notificationEvent(name: string, value: unknown): PushEvent | null {
  // 重连时的回放不是新进展。
  if (name !== 'codex.recv' || !isRecord(value) || value.replay || !isRecord(value.msg) || !isRecord(value.msg.params)) return null
  const { method, params, id } = value.msg
  const watch = parseWatch({ targetId: value.targetId, agent: value.agent ?? 'codex', threadId: params.threadId ?? params.conversationId })
  if (!watch || typeof method !== 'string') return null
  // 用户主动停止的一轮不提醒，与电脑和 Android 通知一致。
  if (method === 'turn/completed' && isRecord(params.turn) && identifier(params.turn.id) && params.turn.status !== 'interrupted') {
    return { watch, kind: 'turn-completed', id: params.turn.id }
  }
  if (APPROVAL_METHODS.has(method) && (identifier(id) || typeof id === 'number' && Number.isFinite(id))) {
    return { watch, kind: 'approval', id: JSON.stringify([method, id, params.itemId ?? null]) }
  }
  return null
}

function publicKey(privateKey: KeyObject): string {
  const jwk = privateKey.export({ format: 'jwk' })
  if (jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') throw new Error('Invalid VAPID key')
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url')
}

export function vapidAuthorization(privateKey: KeyObject, audience: string, contact: string, now: number): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  // RFC 8292 用 ES256 的 IEEE P1363 签名（r 和 s），不是 OpenSSL 默认的 DER 签名。
  const data = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode({ aud: audience, exp: Math.floor(now / 1000) + PUSH_TTL, sub: contact })}`
  const signature = sign('sha256', Buffer.from(data), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')
  return `vapid t=${data}.${signature}, k=${publicKey(privateKey)}`
}

export function encryptPush(message: Uint8Array, receiverKey: Uint8Array, authSecret: Uint8Array): Buffer {
  // RFC 8291 / RFC 8188。每条推送用一次 ECDH 密钥与随机 salt，单记录最后一个字节为 0x02。
  if (message.length > 3993) throw new Error('Web Push payload exceeds one record')
  const sender = createECDH('prime256v1')
  const senderKey = sender.generateKeys()
  const sharedKey = sender.computeSecret(receiverKey)
  const context = Buffer.concat([Buffer.from('WebPush: info\0'), receiverKey, senderKey])
  const ikm = Buffer.from(hkdfSync('sha256', sharedKey, authSecret, context, 32))
  const salt = randomBytes(16)
  const key = hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16)
  const nonce = hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12)
  const cipher = createCipheriv('aes-128-gcm', Buffer.from(key), Buffer.from(nonce))
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([message, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()])
  const recordHeader = Buffer.alloc(5)
  recordHeader.writeUInt32BE(4096)
  recordHeader[4] = senderKey.length
  return Buffer.concat([salt, recordHeader, senderKey, encrypted])
}

function subscriptionsFrom(value: unknown): Map<string, PushDevice> {
  const entries = new Map<string, PushDevice>()
  if (!isRecord(value)) return entries
  for (const [id, record] of Object.entries(value)) {
    if (!isRecord(record) || typeof record.origin !== 'string' || !record.origin.startsWith('https:') || !isRecord(record.subscription)) continue
    const { endpoint, p256dh, auth } = record.subscription
    const subscription = parseSubscription({ endpoint, keys: { p256dh, auth } })
    const watch = parseWatch(record.watch)
    if (subscription) entries.set(id, { origin: record.origin, subscription, language: record.language === 'en' ? 'en' : 'zh', ...(watch ? { watch } : {}) })
  }
  return entries
}

export class MobileWebPush {
  private state: PushState | null | undefined
  private queue = Promise.resolve<unknown>(undefined)
  private seen = new Map<string, number>()
  private sending = new Map<string, AbortController>()
  private readonly origins = new Map<string, AbortController>()
  private readonly now: () => number
  private readonly send: typeof fetch

  constructor(private readonly options: MobileWebPushOptions) {
    this.now = options.now ?? Date.now
    this.send = options.send ?? fetch
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation)
    this.queue = result.catch(() => undefined)
    return result
  }

  private async load(create: boolean): Promise<PushState | null> {
    if (!this.options.directory) return null
    if (this.state !== undefined && (this.state || !create)) return this.state
    if (this.state === undefined) {
      try {
        const raw: unknown = JSON.parse(await readFile(join(this.options.directory, 'web-push.json'), 'utf8'))
        if (isRecord(raw) && typeof raw.privateKey === 'string') {
          const privateKey = createPrivateKey(raw.privateKey)
          publicKey(privateKey)
          this.state = { privateKey, devices: subscriptionsFrom(raw.devices) }
          return this.state
        }
      } catch {
        // 首次使用没有文件。损坏的状态会在下一次启用推送时重新生成。
      }
      this.state = null
    }
    if (!create) return null
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const state = { privateKey, devices: new Map<string, PushDevice>() }
    await this.persist(state)
    return state
  }

  private async persist(state: PushState): Promise<void> {
    const directory = this.options.directory!
    const file = join(directory, 'web-push.json')
    const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`
    const privateKey = state.privateKey.export({ type: 'pkcs8', format: 'pem' })
    await mkdir(directory, { recursive: true })
    try {
      await writeFile(temporary, JSON.stringify({ privateKey, devices: Object.fromEntries(state.devices) }), { flag: 'wx', mode: 0o600 })
      await rename(temporary, file)
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined)
    }
    this.state = state
  }

  async handle(req: IncomingMessage, res: ServerResponse, deviceId: string, origin: string): Promise<void> {
    if (!this.options.directory || !origin.startsWith('https:')) return sendError(res, 404, 'push_unavailable', '网页通知需要 HTTPS 地址')
    if (req.method === 'GET') {
      const state = (await this.exclusive(() => this.load(true)))!
      return sendJson(res, 200, { publicKey: publicKey(state.privateKey), enabled: state.devices.get(deviceId)?.origin === origin })
    }
    if (req.method === 'DELETE') {
      this.sending.get(deviceId)?.abort()
      await this.remove(deviceId, origin)
      return sendJson(res, 200, { ok: true })
    }
    if (req.method !== 'POST') return sendError(res, 405, 'method_not_allowed', '请求方法不被允许', { Allow: 'GET, POST, DELETE' })
    const payload = await readJsonBody(req, MAX_REQUEST_BYTES)
    const record = isRecord(payload) ? payload : {}
    const subscription = parseSubscription(record.subscription)
    const watch = record.watch === undefined ? undefined : parseWatch(record.watch)
    if ((record.subscription !== undefined && !subscription) || watch === null || (!subscription && !watch)) {
      return sendError(res, 400, 'invalid_params', '网页通知订阅无效')
    }
    const enabled = await this.exclusive(async () => {
      if (!await this.options.isPaired(deviceId)) return false
      const state = (await this.load(true))!
      const devices = new Map(state.devices)
      const previous = devices.get(deviceId)
      if (!subscription && previous?.origin !== origin) return false
      if (subscription) {
        for (const [id, device] of devices) {
          if (id !== deviceId && device.subscription.endpoint === subscription.endpoint) devices.delete(id)
        }
      }
      const desiredWatch = watch ?? (previous?.origin === origin ? previous.watch : undefined)
      devices.set(deviceId, {
        origin, subscription: subscription ?? previous!.subscription, language: record.language === 'en' ? 'en' : 'zh',
        ...(desiredWatch ? { watch: desiredWatch } : {}),
      })
      await this.persist({ ...state, devices })
      return true
    })
    if (!enabled) return sendError(res, 403, 'push_unavailable', '请先启用网页通知')
    sendJson(res, 200, { ok: true })
  }

  private remove(deviceId: string, origin?: string, endpoint?: string): Promise<void> {
    return this.exclusive(async () => {
      const state = await this.load(false)
      const device = state?.devices.get(deviceId)
      if (!state || !device || origin && device.origin !== origin || endpoint && device.subscription.endpoint !== endpoint) return
      const devices = new Map(state.devices)
      devices.delete(deviceId)
      await this.persist({ ...state, devices })
    })
  }

  revoke(deviceId: string): void {
    this.sending.get(deviceId)?.abort()
    void this.remove(deviceId).catch(() => undefined)
  }

  revokeAll(): void {
    this.abortDeliveries()
    void this.exclusive(async () => {
      const state = await this.load(false)
      if (state?.devices.size) await this.persist({ ...state, devices: new Map() })
    }).catch(() => undefined)
  }

  abortDeliveries(origin?: string): void {
    for (const [address, controller] of this.origins) {
      if (origin !== undefined && address !== origin) continue
      controller.abort()
      this.origins.delete(address)
    }
  }

  observe(name: string, payload: unknown, ...origins: (string | undefined)[]): void {
    if (!this.options.directory) return
    const event = notificationEvent(name, payload)
    if (!event) return
    const active = new Map<string, AbortSignal>()
    for (const origin of origins) {
      if (!origin?.startsWith('https:')) continue
      const controller = this.origins.get(origin) ?? new AbortController()
      this.origins.set(origin, controller)
      active.set(origin, controller.signal)
    }
    if (active.size) void this.broadcast(event, active).catch(() => undefined)
  }

  private async broadcast(event: PushEvent, active: Map<string, AbortSignal>): Promise<void> {
    const state = await this.exclusive(() => this.load(false))
    if (!state) return
    for (const [deviceId, device] of state.devices) {
      const signal = active.get(device.origin)
      const watch = device.watch
      if (!signal || signal.aborted || watch?.targetId !== event.watch.targetId || watch.agent !== event.watch.agent || watch.threadId !== event.watch.threadId) continue
      const key = JSON.stringify([deviceId, watch.targetId, watch.agent, watch.threadId, event.kind, event.id])
      if (this.sending.has(deviceId) || this.seen.has(key)) continue
      const now = this.now()
      for (const [previous, date] of this.seen) {
        if (now - date > 24 * 60 * 60 * 1000 || this.seen.size >= 512) this.seen.delete(previous)
        else break
      }
      this.seen.set(key, now)
      void this.deliver(state.privateKey, deviceId, device, event.kind, signal).catch(() => undefined)
    }
  }

  private async deliver(privateKey: KeyObject, deviceId: string, device: PushDevice, kind: PushEvent['kind'], signal: AbortSignal): Promise<void> {
    const endpoint = webPushEndpoint(device.subscription.endpoint)
    if (!endpoint) return
    const controller = new AbortController()
    this.sending.set(deviceId, controller)
    try {
      if (!await this.options.isPaired(deviceId) || controller.signal.aborted || signal.aborted) return
      // 只把通用通知种类和语言发给推送服务，不带文件、消息、线程或身份信息。
      const message = Buffer.from(JSON.stringify({ kind, language: device.language }))
      const body = encryptPush(message, Buffer.from(device.subscription.p256dh, 'base64url'), Buffer.from(device.subscription.auth, 'base64url'))
      const response = await this.send(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, controller.signal, AbortSignal.timeout(PUSH_TIMEOUT)]),
        headers: {
          Authorization: vapidAuthorization(privateKey, endpoint.origin, device.origin, this.now()),
          TTL: String(PUSH_TTL), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
        },
        body: Uint8Array.from(body),
      })
      await response.body?.cancel().catch(() => undefined)
      if (response.status === 404 || response.status === 410) await this.remove(deviceId, device.origin, endpoint.href)
    } finally {
      if (this.sending.get(deviceId) === controller) this.sending.delete(deviceId)
    }
  }
}
