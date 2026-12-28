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
