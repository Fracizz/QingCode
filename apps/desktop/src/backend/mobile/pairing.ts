import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const PAIR_FAILURE_LIMIT = 10
export const PAIR_LOCK_MS = 10 * 60_000
export const PAIR_FAILURE_WINDOW_MS = PAIR_LOCK_MS

export type PairFailureState = {
  count: number
  lockedUntil: number
  updatedAt: number
}

export type MobileDeviceRecord = {
  browser?: true
  id: string
  name: string
  tokenHash: string
  portalExpiresAt?: number
  pairedAt: number
  lastSeenAt: number
  lastIp: string
  /** 用户在电脑上单独授予：可在浏览器打开完整工作台，权限等同坐在电脑前。缺省关闭。 */
  workbench?: true
}

export type MobileDevice = Omit<MobileDeviceRecord, 'tokenHash' | 'portalExpiresAt'> & { portal?: true }

type JsonRecord = Record<string, unknown>

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const HASH_64 = /^[0-9a-f]{64}$/i

/** 令牌只在配对响应中出现一次；持久化前先转成定长摘要，比较时也保持常量时间。 */
export function newPairingToken(): string {
  return randomBytes(32).toString('hex')
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export function constantTimeEqual(left: string, right: string): boolean {
  const a = createHash('sha256').update(left, 'utf8').digest()
  const b = createHash('sha256').update(right, 'utf8').digest()
  return timingSafeEqual(a, b)
}

/** 锁定到期或两次失败间隔过长都视为新一轮连续失败。 */
export function normalizePairFailure(
  state: PairFailureState | undefined,
  now: number
): PairFailureState | undefined {
  if (!state) return undefined
  if (state.lockedUntil > now) return state
  if (state.lockedUntil > 0 || now - state.updatedAt >= PAIR_FAILURE_WINDOW_MS) return undefined
  return state
}

export function isPairLocked(state: PairFailureState | undefined, now: number): boolean {
  const active = normalizePairFailure(state, now)
  return active !== undefined && active.lockedUntil > now
}

export function recordPairFailure(
  state: PairFailureState | undefined,
  now: number,
  lockMs = PAIR_LOCK_MS
): PairFailureState {
  const active = normalizePairFailure(state, now)
  if (active && active.lockedUntil > now) return active
  const count = (active?.count ?? 0) + 1
  return {
    count,
    updatedAt: now,
    lockedUntil: count >= PAIR_FAILURE_LIMIT ? now + lockMs : 0,
  }
}

export function cleanDeviceName(raw: unknown): string {
  if (typeof raw !== 'string') return '手机'
  const value = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80)
  return value || '手机'
}

export function makePairedDevice(input: {
  name: unknown
  ip: string
  now: number
  token?: string
  id?: string
}): { token: string; device: MobileDeviceRecord } {
  const token = input.token ?? newPairingToken()
  return {
    token,
    device: {
      id: input.id ?? randomUUID(),
      name: cleanDeviceName(input.name),
      tokenHash: hashToken(token),
      pairedAt: input.now,
      lastSeenAt: input.now,
      lastIp: input.ip || 'unknown',
    },
  }
}

export function publicDevice(device: MobileDeviceRecord): MobileDevice {
  return {
    id: device.id,
    name: device.name,
    pairedAt: device.pairedAt,
    lastSeenAt: device.lastSeenAt,
    lastIp: device.lastIp,
    ...(device.browser ? { browser: true as const } : {}),
    ...(device.portalExpiresAt !== undefined ? { portal: true as const } : device.workbench ? { workbench: true as const } : {}),
  }
}

export function parseDeviceRecords(raw: unknown): MobileDeviceRecord[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.devices)
      ? raw.devices
      : []
  const result: MobileDeviceRecord[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const { id, name, tokenHash, pairedAt, lastSeenAt, lastIp, workbench } = item
    if (typeof id !== 'string' || id === '' || typeof name !== 'string') continue
    if (typeof tokenHash !== 'string' || !HASH_64.test(tokenHash)) continue
    if (typeof pairedAt !== 'number' || !Number.isFinite(pairedAt)) continue
    if (typeof lastSeenAt !== 'number' || !Number.isFinite(lastSeenAt)) continue
    result.push({
      id,
      name,
      tokenHash: tokenHash.toLowerCase(),
      pairedAt,
      lastSeenAt,
      lastIp: typeof lastIp === 'string' ? lastIp : '',
      ...(typeof item.portalExpiresAt === 'number' ? { portalExpiresAt: item.portalExpiresAt } : {}),
      ...(item.browser === true ? { browser: true as const } : {}),
      ...(workbench === true ? { workbench: true as const } : {}),
    })
  }
  return result
}

/** devices.json 的读写串行化，避免事件心跳与 RPC 同时更新 lastSeenAt 时互相覆盖。 */
export class DeviceStore {
  private cache: MobileDeviceRecord[] | null = null
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly file: string,
    private readonly now: () => number = () => Date.now()
  ) {}

  private async load(): Promise<MobileDeviceRecord[]> {
    if (this.cache) return [...this.cache]
    let parsed: unknown = []
    try {
      parsed = JSON.parse(await readFile(this.file, 'utf8')) as unknown
    } catch {
      // 文件缺失或损坏等价于尚未配对设备。
    }
    this.cache = parseDeviceRecords(parsed)
    return [...this.cache]
  }

  private async commit(devices: MobileDeviceRecord[]): Promise<void> {
    this.cache = [...devices]
    await mkdir(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    await writeFile(tmp, `${JSON.stringify(devices, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, this.file)
  }

  private exclusive<T>(fn: (devices: MobileDeviceRecord[]) => Promise<T> | T): Promise<T> {
    const task = this.queue.catch(() => undefined).then(async () => {
      const stored = await this.load()
      const devices = stored.filter((device) => device.portalExpiresAt === undefined || device.portalExpiresAt > this.now())
      if (devices.length !== stored.length) await this.commit(devices)
      return fn(devices)
    })
    this.queue = task.then(() => undefined, () => undefined)
    return task
  }

  async list(): Promise<MobileDevice[]> {
    return this.exclusive((devices) =>
      [...devices]
        .sort((a, b) => b.pairedAt - a.pairedAt)
        .map(publicDevice)
    )
  }

  async add(input: { portalExpiresAt?: number; browser?: boolean; name: unknown; ip: string; now?: number; token?: string }): Promise<{
    token: string
    device: MobileDevice
  }> {
    return this.exclusive(async (devices) => {
      const created = makePairedDevice({
        name: input.name,
        ip: input.ip,
        now: input.now ?? this.now(),
        ...(input.token ? { token: input.token } : {}),
      })
      if (input.browser) created.device.browser = true
      if (input.portalExpiresAt) created.device.portalExpiresAt = input.portalExpiresAt
      await this.commit([...devices, created.device])
      return { token: created.token, device: publicDevice(created.device) }
    })
  }

  /** 账户成员每个 id 只保留一条记录：重新登录只换发令牌，待发队列和回执沿用。 */
  async issue(input: { id: string; name: unknown; ip: string; now?: number }): Promise<string> {
    return this.exclusive(async (devices) => {
      const now = input.now ?? this.now()
      const previous = devices.find((device) => device.id === input.id)
      const created = makePairedDevice({ id: input.id, name: input.name, ip: input.ip, now })
      const device = previous ? { ...created.device, pairedAt: previous.pairedAt } : created.device
      await this.commit([...devices.filter((item) => item.id !== input.id), device])
      return created.token
    })
  }

  /**
   * 全表比较而不提前返回，避免令牌摘要的命中位置泄漏时间信息。
   * name 是手机本次上报的机型，旧配对记录据此更新名称，无需重新配对。
   */
  async authenticate(token: string, ip: string, now = this.now(), { name, browser }: { name?: string; browser?: boolean } = {}): Promise<MobileDevice | null> {
    const presented = hashToken(token.toLowerCase())
    return this.exclusive(async (devices) => {
      let matchIndex = -1
      for (let index = 0; index < devices.length; index += 1) {
        const device = devices[index]
        if (!device) continue
        if (constantTimeEqual(presented, device.tokenHash) && matchIndex < 0) matchIndex = index
      }
      const matched = matchIndex >= 0 ? devices[matchIndex] : undefined
      if (!matched) return null
      const updated: MobileDeviceRecord = {
        ...(browser ? { browser: true } : {}),
        ...matched, lastSeenAt: now, lastIp: ip, ...(name ? { name: cleanDeviceName(name) } : {}),
      }
      const next = [...devices]
      next[matchIndex] = updated
      await this.commit(next)
      return publicDevice(updated)
    })
  }

  async touch(id: string, ip: string, now = this.now()): Promise<boolean> {
    return this.exclusive(async (devices) => {
      const index = devices.findIndex((device) => device.id === id)
      const matched = index >= 0 ? devices[index] : undefined
      if (!matched) return false
      const next = [...devices]
      next[index] = { ...matched, lastSeenAt: now, lastIp: ip }
      await this.commit(next)
      return true
    })
  }

  /** 已认证请求继续处理前，可同步核对设备是否仍在配对表中。 */
  isPaired(id: string): boolean {
    return this.cache?.some((device) => device.id === id && (device.portalExpiresAt === undefined || device.portalExpiresAt > this.now())) ?? false
  }

  /** 请求处理期间授权可能刚被收回，执行前同步核对。 */
  canUseWorkbench(id: string): boolean {
    return this.isPaired(id) && (this.cache?.some((device) => device.id === id && (device.portalExpiresAt !== undefined || device.workbench === true)) ?? false)
  }

  async setWorkbench(id: string, enabled: boolean): Promise<boolean> {
    return this.exclusive(async (devices) => {
      if (!devices.some((device) => device.id === id && device.portalExpiresAt === undefined)) return false
      await this.commit(devices.map((device) => {
        if (device.id !== id) return device
        const { workbench: _previous, ...rest } = device
        return enabled ? { ...rest, workbench: true } : rest
      }))
      return true
    })
  }

  async revoke(id: string): Promise<boolean> {
    return this.exclusive(async (devices) => {
      const next = devices.filter((device) => device.id !== id)
      if (next.length === devices.length) return false
      await this.commit(next)
      return true
    })
  }

  async revokeAll(): Promise<void> {
    return this.exclusive(async () => {
      await this.commit([])
    })
  }
}

export function deviceFilePath(directory: string): string {
  return join(directory, 'devices.json')
}
