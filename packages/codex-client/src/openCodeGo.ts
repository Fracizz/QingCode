import { t } from '../../protocol/src/i18n'
import { isOpenCodeGoProvider, type OpenCodeGoProvider, type OpenCodeGoQuota } from '../../protocol/src/openCodeGo'
import { piModelProvider } from './agentAuth'
import type { CodexRpcLike } from './api'
import { CodexRpcError } from './rpc'

export type { OpenCodeGoQuota }

export function openCodeGoProvider(model: string | null | undefined): OpenCodeGoProvider | undefined {
  const provider = piModelProvider(model ?? undefined)
  return isOpenCodeGoProvider(provider) ? provider : undefined
}

export async function requestOpenCodeGoQuota(rpc: CodexRpcLike, provider: OpenCodeGoProvider): Promise<OpenCodeGoQuota | null> {
  try {
    return await rpc.request('qingcode/pi/quota/read', { provider })
  } catch (error) {
    // 旧版桥不支持时保留原来的历史报表。
    if (error instanceof CodexRpcError && error.code === -32601) return null
    return { error: 'unavailable' }
  }
}

export function openCodeGoView(quota: OpenCodeGoQuota | null | undefined) {
  if (quota === null) return null
  if (!quota) return { message: t('正在查询额度…') }
  if ('error' in quota) {
    const messages = {
      auth: t('认证失败，请在目标机检查 pi 的 OpenCode API key。'),
      forbidden: t('无法访问用量，请检查 OpenCode Go 订阅。'),
      unavailable: t('暂时无法查询额度，请稍后刷新。'),
      unsupported: t('查询需要目标机安装 pi 1.6 及以上版本和 curl 8.3 及以上版本。'),
      empty: t('暂无额度数据'),
    }
    return { message: messages[quota.error] }
  }
  const labels = { rolling: t('5 小时'), weekly: t('每周'), monthly: t('每月') }
  return { rows: quota.windows.map(({ period, usedPercent, resetsAt, limited }) => ({
    period,
    label: limited ? t('{period} · 已达上限', { period: labels[period] })
      : t('{period} · 已用 {percent}%', { period: labels[period], percent: usedPercent }),
    value: { usedPercent: limited ? 100 : usedPercent, resetsAt, windowDurationMins: null },
  })) }
}

type Reading = OpenCodeGoQuota | null
type Entry = {
  at: number
  value?: Reading
  pending?: Promise<void>
  listeners: Set<(quota: Reading) => void>
}

// 同一连接按提供方隔离，自动查询与多个详情复用在途请求，断开后不持久化账号数据。
const readings = new WeakMap<CodexRpcLike, Map<OpenCodeGoProvider, Entry>>()

function entryFor(rpc: CodexRpcLike, provider: OpenCodeGoProvider): Entry {
  let entries = readings.get(rpc)
  if (!entries) {
    entries = new Map()
    readings.set(rpc, entries)
  }
  let entry = entries.get(provider)
  if (!entry) {
    entry = { at: -Infinity, listeners: new Set() }
    entries.set(provider, entry)
  }
  return entry
}

export async function refreshOpenCodeGoQuota(
  rpc: CodexRpcLike, provider: OpenCodeGoProvider, minutes: number,
): Promise<void> {
  const entry = entryFor(rpc, provider)
  if (entry.pending) return entry.pending
  if (Date.now() - entry.at < minutes * 60_000) return
  entry.at = Date.now()
  const pending = requestOpenCodeGoQuota(rpc, provider).then((quota) => {
    if (entry.pending !== pending) return
    entry.value = quota
    for (const listener of entry.listeners) listener(quota)
  }).finally(() => { if (entry.pending === pending) entry.pending = undefined })
  entry.pending = pending
  return pending
}

export async function recheckProviderQuota(rpc: CodexRpcLike, provider?: string): Promise<void> {
  if (isOpenCodeGoProvider(provider)) await refreshOpenCodeGoQuota(rpc, provider, 0)
}

export function clearOpenCodeGoQuota(rpc: CodexRpcLike, provider?: string): void {
  if (!isOpenCodeGoProvider(provider)) return
  const entry = entryFor(rpc, provider)
  entry.pending = undefined
  entry.value = undefined
  entry.at = -Infinity
  for (const listener of entry.listeners) listener(null)
}

export function watchOpenCodeGoQuota(
  rpc: CodexRpcLike, provider: OpenCodeGoProvider, minutes: number | null, update: (quota: Reading) => void,
): () => void {
  const entry = entryFor(rpc, provider)
  entry.listeners.add(update)
  // 标题栏只订阅已有读数，自动查询仍受目标活动和前台状态控制。
  if (entry.value !== undefined && (minutes === null || Date.now() - entry.at < minutes * 60_000)) update(entry.value)
  if (minutes !== null) void refreshOpenCodeGoQuota(rpc, provider, minutes)
  return () => { entry.listeners.delete(update) }
}
