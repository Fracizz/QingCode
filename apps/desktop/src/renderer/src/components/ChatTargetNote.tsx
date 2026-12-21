import { isTargetDisabled, t, translateMessage } from '@qn/codex-client'
import { WifiOff } from 'lucide-react'
import { sshNodeInstallCommand } from '../../../shared/sshNodeInstall'
import { isTargetBusy } from '../lib/targetStatus'
import { needsSshPassword, useTargets } from '../store/targets'
import { ErrorNote, FeedbackAction, FeedbackRow } from './FeedbackRow'
import { LoadingIcon } from './LoadingIcon'
import { openSshNodeInstall } from './SshNodeInstallDialog'
import { SshNodeInstallNotice } from './SshNodeInstallNotice'
import { targetDisplayName } from './targetName'
import { hostComputerName } from '../lib/webWorkbench'

const statusClassName = 'mb-3 rounded-lg bg-qn-inset px-3 py-2 text-ui leading-5 text-qn-muted'

export function ChatTargetNote({ targetId, onConnect }: { targetId: string; onConnect?: (id: string) => void }) {
  const target = useTargets((s) => s.targets.find((item) => item.id === targetId))
  const connection = useTargets((s) => s.states[targetId])
  const error = useTargets((s) => s.connectErrors[targetId])
  const state = connection?.state ?? 'idle'
  if (isTargetDisabled(target)) {
    return <FeedbackRow message={t('目标已禁用，请在电脑的连接设置中启用。')} icon={<WifiOff size={15} />} className={statusClassName} />
  }
  if (state === 'ready') return null

  const name = target ? targetDisplayName(target) : targetId === 'local' ? hostComputerName(t('本机')) : null
  if (isTargetBusy(state)) {
    const message = state === 'deploying' && name
      ? t('正在准备「{name}」上的服务…', { name })
      : name ? t('正在连接「{name}」…', { name }) : t('正在连接…')
    return <FeedbackRow message={message} icon={<LoadingIcon size={15} />} className={statusClassName} />
  }

  const failed = state === 'error'
  const heading = name
    ? failed ? t('无法连接到「{name}」', { name }) : t('主机「{name}」未连接', { name })
    : failed ? t('连接失败') : t('项目主机未连接')
  const detail = failed && target ? error ?? connection?.detail : undefined
  if (target?.kind === 'ssh' && detail && sshNodeInstallCommand(detail)) {
    return <SshNodeInstallNotice message={detail} className="mb-3"
      onRetry={onConnect && (() => onConnect(targetId))}
      onInstall={(event) => openSshNodeInstall({ target, trigger: event.currentTarget })} />
  }
  const needsPassword = needsSshPassword(target)
  const actions = onConnect && target && (
    <FeedbackAction className="underline underline-offset-2" onClick={() => onConnect(targetId)}>
      {needsPassword ? t('输入 SSH 密码') : failed ? t('重新连接') : t('连接')}
    </FeedbackAction>
  )
  if (!failed) return <FeedbackRow message={heading} icon={<WifiOff size={15} />} actions={actions} className={statusClassName} />
  return <ErrorNote
    message={detail ? `${heading}\n${translateMessage(detail)}` : heading}
    actions={actions}
    className="mb-3 select-text"
  />
}
