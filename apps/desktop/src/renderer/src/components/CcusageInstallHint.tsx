import { useState } from 'react'
import { t } from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import { agentLabel } from '../lib/agents'
import { BackendCallError, call } from '../lib/backend'
import { friendlyError } from '../lib/errors'

/** 目标机缺少 ccusage 时的提示，本机和 SSH 目标可一键安装，直连目标交给主机管理员。 */
export function CcusageInstallHint({ targetId, agent, direct, onInstalled, className = '' }: {
  targetId: string; agent: AgentKind; direct: boolean; onInstalled: () => void; className?: string
}) {
  const [installing, setInstalling] = useState(false)
  const [error, setError] = useState<string>()

  async function install() {
    setInstalling(true)
    setError(undefined)
    try {
      await call('plugins.installCcusage', { id: targetId })
      onInstalled()
    } catch (err) {
      // 用户主动取消不算失败，不显示错误。
      if (!(err instanceof BackendCallError && err.code === 'cancelled')) setError(friendlyError(err, t('安装失败')))
    } finally {
      setInstalling(false)
    }
  }

  return (
    <p className={`rounded-lg bg-qn-inset px-3 py-2.5 text-ui-sm text-qn-muted ${className}`} role="status">
      {t('未检测到可用的 ccusage。建议优先安装 ccusage，查看 {agent} 的历史用量。', { agent: agentLabel(agent) })}{' '}
      {direct ? t('请让目标机管理员安装 ccusage。') : t('可一键安装，也可在「设置 → 插件」导入离线包。')}
      {!direct && (installing
        ? <button type="button" className="qn-button-subtle ml-2" onClick={() => void call('plugins.cancelInstall', { id: targetId }).catch(() => undefined)}>
          {t('取消安装')}
        </button>
        : <button type="button" className="qn-button-subtle ml-2" onClick={() => void install()}>{t('安装 ccusage')}</button>)}
      {installing && <span className="ml-2">{t('正在安装…')}</span>}
      {error && <span className="mt-1 block text-qn-danger">{error}</span>}
    </p>
  )
}
