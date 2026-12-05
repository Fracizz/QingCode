import { t } from '@qn/codex-client'
import { useState } from 'react'
import { agentLabel } from '../agents'
import { getGateway } from '../client'
import { NativeRequestError } from '../native'
import type { AgentKind } from '../types'
import type { UsageInstallHint } from './UsageHistorySection'

type Connection = Parameters<ReturnType<typeof getGateway>['rpc']>[0]

/**
 * 目标机缺少 ccusage 时的安装提示。点击后由已配对电脑下载、校验并安装，
 * 直连目标只能由主机管理员处理。成功后调用 onInstalled 重新读取报表。
 */
export function useCcusageInstallHint(
  connection: Connection | undefined, targetId: string, direct: boolean, onInstalled: () => void,
): (agent: AgentKind, missing: boolean | undefined) => UsageInstallHint | undefined {
  const [installing, setInstalling] = useState(false)
  const [error, setError] = useState<string>()

  async function install() {
    if (!connection || installing) return
    setInstalling(true)
    setError(undefined)
    try {
      // 下载加安装可能超过默认超时，放宽到 5 分钟，用户可随时取消。
      await getGateway().rpc<unknown>(connection, 'plugins.installCcusage', { targetId }, undefined, 300_000)
      onInstalled()
    } catch (err) {
      if (err instanceof NativeRequestError && err.code === 'cancelled') return
      setError(err instanceof NativeRequestError && err.code === 'forbidden'
        ? t('电脑端版本过旧，请先更新电脑端，或在电脑端「设置 → 插件」安装。')
        : err instanceof Error ? err.message : t('安装失败'))
    } finally {
      setInstalling(false)
    }
  }

  return (agent, missing) => {
    if (!connection || !missing || agent === 'codex') return undefined
    const recommendation = t('未检测到可用的 ccusage。建议优先安装 ccusage，查看 {agent} 的历史用量。', { agent: agentLabel(agent) })
    if (direct) return { text: `${recommendation} ${t('请让目标机管理员安装 ccusage。')}` }
    return {
      text: `${recommendation} ${error ?? t('可一键安装，由电脑端下载并校验。')}`,
      action: installing
        ? { label: t('取消安装'), busy: false, onClick: () => void getGateway().rpc<unknown>(connection, 'plugins.cancelInstall', { targetId }).catch(() => undefined) }
        : { label: t('安装 ccusage'), busy: false, onClick: () => void install() },
    }
  }
}
