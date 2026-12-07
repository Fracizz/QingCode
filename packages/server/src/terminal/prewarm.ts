// 终端预热的纯逻辑：规格签名、路径比较、声明差集、过期与 LRU、异常退出退避。不碰任何 IO。
import type { TermAgentLaunch } from '@qn/protocol'

/** 声明有效期；客户端每 5 分钟续一次。 */
export const PREWARM_TTL_MS = 10 * 60 * 1000
/** 同时保留的 cwd 声明上限。 */
export const PREWARM_MAX_CWDS = 2
/** 进程异常退出后的重试退避；用尽后不再重试，直到下次声明。 */
export const PREWARM_RETRY_DELAYS_MS: readonly number[] = [30 * 1000, 2 * 60 * 1000, 5 * 60 * 1000]

/** 普通 Shell 的规格：隐藏终端一律用默认 Shell、默认尺寸、无自定义 env。 */
export const SHELL_SPEC = 'shell'
const AGENT_SPEC_PREFIX = 'agent:'

/** 递归排序对象键，让 kind + runtime 的 JSON 与字段先后顺序无关。 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`
}

/** Agent 规格只取 kind 与 runtime；from/fork 属于一次性启动，不参与预热。 */
export function agentSpec(agent: TermAgentLaunch): string {
  return `${AGENT_SPEC_PREFIX}${canonicalJson({ kind: agent.kind, runtime: agent.runtime ?? {} })}`
}

/** 声明转成去重后的规格集合；同一 cwd 每个规格最多一个隐藏终端。 */
export function desiredSpecs(shell: boolean, agents: readonly TermAgentLaunch[]): string[] {
  const specs = agents.map(agentSpec)
  if (shell) specs.unshift(SHELL_SPEC)
  return [...new Set(specs)]
}

/** term.open 能否领取预热条目：带 from/fork 的启动计划不属于可复用规格。 */
export function claimSpec(agent?: TermAgentLaunch): string | null {
  if (!agent) return SHELL_SPEC
  if (agent.from !== undefined || agent.fork !== undefined) return null
  return agentSpec(agent)
}

/** 与手机网关一致：Windows 忽略大小写与分隔符差异，POSIX 只规整 . 与 ..。 */
export function prewarmPathKey(cwd: string, platform: NodeJS.Platform = process.platform): string {
  const windows = platform === 'win32'
  const value = windows ? cwd.replace(/^\/(?=[A-Za-z]:[\\/])/, '').replace(/\\/g, '/') : cwd
  const parts: string[] = []
  for (const part of value.split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return windows ? parts.join('/').toLowerCase() : `/${parts.join('/')}`
}

export interface SpecDiff {
  add: string[]
  keep: string[]
  remove: string[]
}

/** 声明式差集：仍需要的保留，不再需要的结束，缺少的异步补齐。 */
export function diffSpecs(desired: readonly string[], existing: readonly string[]): SpecDiff {
  const want = new Set(desired)
  const have = new Set(existing)
  return {
    add: desired.filter((spec) => !have.has(spec)),
    keep: existing.filter((spec) => want.has(spec)),
    remove: existing.filter((spec) => !want.has(spec)),
  }
}

export interface PrewarmDeclarationState {
  key: string
  cwd: string
  specs: string[]
  declaredAt: number
}

export function isExpired(declaredAt: number, now: number, ttlMs: number = PREWARM_TTL_MS): boolean {
  return now - declaredAt >= ttlMs
}

export interface PrewarmPlanResult {
  declarations: PrewarmDeclarationState[]
  /** 声明被清除（过期、LRU 挤出或显式清空）的 cwd，需结束其全部条目。 */
  closedKeys: string[]
}

/**
 * 声明式计划：先清过期，再按声明时刻挤出最久未声明的 cwd；空集合直接清除该 cwd。
 * 重新声明同一个 cwd 时续上旧条目，不把它列入 closedKeys。
 */
export function planDeclarations(
  current: readonly PrewarmDeclarationState[],
  next: { key: string; cwd: string; specs: readonly string[]; at: number },
  options: { ttlMs?: number; maxCwds?: number } = {},
): PrewarmPlanResult {
  const ttl = options.ttlMs ?? PREWARM_TTL_MS
  const max = Math.max(1, options.maxCwds ?? PREWARM_MAX_CWDS)
  const active = current.filter((item) => !isExpired(item.declaredAt, next.at, ttl))
  const closedKeys = current
    .filter((item) => isExpired(item.declaredAt, next.at, ttl) && item.key !== next.key)
    .map((item) => item.key)
  if (next.specs.length === 0) {
    if (active.some((item) => item.key === next.key)) closedKeys.push(next.key)
    return { declarations: active.filter((item) => item.key !== next.key), closedKeys }
  }
  const rest = active.filter((item) => item.key !== next.key)
  const declarations: PrewarmDeclarationState[] = [
    ...rest,
    { key: next.key, cwd: next.cwd, specs: [...next.specs], declaredAt: next.at },
  ]
  while (declarations.length > max) {
    // declaredAt 最小的先淘汰；同一刻按原顺序，刚声明的 cwd 排在最后。
    let oldest = 0
    for (let index = 1; index < declarations.length; index++) {
      if (declarations[index]!.declaredAt < declarations[oldest]!.declaredAt) oldest = index
    }
    const [evicted] = declarations.splice(oldest, 1)
    if (evicted) closedKeys.push(evicted.key)
  }
  return { declarations, closedKeys }
}

/** 第 n 次连续异常退出后的等待毫秒数；退避表用尽返回 null，等下次声明。 */
export function prewarmRetryDelay(failures: number): number | null {
  return PREWARM_RETRY_DELAYS_MS[failures - 1] ?? null
}
