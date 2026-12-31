import { t } from '../../protocol/src/i18n'
import { isRecord } from '../../protocol/src/guards'
import { AGENT_AUTH_STATUS_MAX_AGE_MS, type AgentAccountDetails, type AgentAuthStatus, type AgentKind, type ServerResult } from '../../protocol/src/messages'

export type { AgentAccountDetails, AgentAuthStatus } from '../../protocol/src/messages'

const statuses: readonly AgentAuthStatus[] = ['loggedIn', 'apiKey', 'configured', 'required', 'notRequired', 'providerRequired', 'unknown']
export type AgentAuthReadings = Partial<Record<AgentKind, { status: AgentAuthStatus; provider?: string }>>

export function isAgentAuthStatus(value: unknown): value is AgentAuthStatus {
  return statuses.some((status) => status === value)
}

async function readAgentAuth(request: () => Promise<unknown>): Promise<ServerResult<'agent.authStatus'>> {
  try {
    const result = await request()
    if (isRecord(result)) {
      const status = isAgentAuthStatus(result.status) ? result.status : 'unknown'
      const cacheForMs = result.cacheForMs
      return {
        status,
        ...(typeof cacheForMs === 'number' && Number.isFinite(cacheForMs)
          ? { cacheForMs: Math.max(0, Math.min(cacheForMs, AGENT_AUTH_STATUS_MAX_AGE_MS)) } : {}),
      }
    }
  } catch {
    // 旧目标、断线和不支持的 CLI 均无法确认。
  }
  return { status: 'unknown' }
}

export async function readAgentAuthStatus(request: () => Promise<unknown>): Promise<AgentAuthStatus> {
  return (await readAgentAuth(request)).status
}

/** 选择器反复打开时复用状态；手动检测可跳过缓存，仍合并同一配置的在途请求。 */
export function createAgentAuthCache() {
  const readings = new Map<string, { status: AgentAuthStatus; expiresAt: number }>()
  const pending = new Map<string, Promise<AgentAuthStatus>>()

  return (key: string, request: () => Promise<unknown>, refresh = false): Promise<AgentAuthStatus> => {
    const active = pending.get(key)
    if (active) return active
    const now = Date.now()
    for (const [id, reading] of readings) {
      if (reading.expiresAt <= now) readings.delete(id)
    }
    const cached = readings.get(key)
    if (cached && !refresh) return Promise.resolve(cached.status)

    const result = readAgentAuth(request).then(({ status, cacheForMs }) => {
      // 用请求开始时间扣除往返耗时，也不依赖两台设备的时钟同步。
      const expiresAt = cacheForMs === undefined ? Date.now() + AGENT_AUTH_STATUS_MAX_AGE_MS : now + cacheForMs
      readings.set(key, { status, expiresAt })
      pending.delete(key)
      return status
    })
    pending.set(key, result)
    return result
  }
}

export function agentAuthStatusLabel(status: AgentAuthStatus): string {
  switch (status) {
    case 'loggedIn': return t('已登录')
    case 'apiKey': return t('已配置 API key')
    case 'configured': return t('已配置认证')
    case 'required': return t('需要认证')
    case 'notRequired': return t('使用当前模型无需登录 OpenAI')
    case 'providerRequired': return t('指定 Pi 提供方后可检测认证')
    case 'unknown': return t('无法确认认证状态')
  }
}

export function piModelProvider(model: string | undefined): string | undefined {
  const separator = model?.indexOf('/') ?? -1
  return separator > 0 ? model?.slice(0, separator) : undefined
}

export function maskedAccountEmail(email: string): string {
  const separator = email.lastIndexOf('@')
  return separator > 0 ? (separator > 1 ? Array.from(email)[0] : '') + '***' + email.slice(separator) : '***'
}

// A running app-server may still publish the previous account's quota.
// Scope the mismatch to that RPC instance so a restart needs no global reset.
const staleCodexAccounts = new WeakSet<object>()

export function observeCodexAccount(rpc: object, details: AgentAccountDetails): void {
  if (details.status === 'required' || details.outOfSync) staleCodexAccounts.add(rpc)
  else if (details.status !== 'unknown') staleCodexAccounts.delete(rpc)
}

export function staleCodexAccount(rpc: object | undefined): boolean {
  return !!rpc && staleCodexAccounts.has(rpc)
}

export function accountSignedOut(raw: unknown): boolean {
  return isRecord(raw) && raw.account === null && raw.requiresOpenaiAuth === true
}

export async function readAccountDetails(request: () => Promise<unknown>): Promise<AgentAccountDetails> {
  const raw = await request().catch(() => undefined)
  if (!isRecord(raw) || !isAgentAuthStatus(raw.status)) return { status: 'unknown' }
  const result: AgentAccountDetails = { status: raw.status }
  if (raw.outOfSync === true) result.outOfSync = true
  if (raw.status === 'loggedIn' || raw.status === 'configured') {
    for (const field of ['method', 'email', 'plan', 'organization'] as const) {
      const value = raw[field]
      if (typeof value === 'string' && value.length <= 254 && value.trim() && !/[\x00-\x1f\x7f]/.test(value)) {
        result[field] = value.trim()
      }
    }
  }
  return result
}
