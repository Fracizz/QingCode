import { t, translateMessage } from '@qn/codex-client'
import { CircleAlert, Download } from 'lucide-react'
import type { MouseEvent } from 'react'
import { sshNodeInstallCommand } from '../../../shared/sshNodeInstall'
import { cn } from '../lib/cn'
import { FeedbackClose, useNoticeDismissal } from './FeedbackRow'
import { CopySshNodeInstallCommand } from './CopySshNodeInstallCommand'

export function SshNodeInstallNotice({ message, onInstall, onRetry, className }: {
  message: string
  onInstall: (event: MouseEvent<HTMLButtonElement>) => void
  onRetry?: () => void
  className?: string
}) {
  const { hidden, dismiss } = useNoticeDismissal(message)
  if (hidden || !sshNodeInstallCommand(message)) return null

  const reason = message.split('\n')[0]
  return (
    <div className={cn('flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg bg-qn-warn/10 px-3 py-2.5', className)}>
      <div role="status" className="flex min-w-0 flex-1 basis-48 items-start gap-2">
        <CircleAlert size={16} className="mt-0.5 shrink-0 text-qn-warn" aria-hidden />
        <div className="min-w-0">
          <p className="text-ui font-medium text-qn-text">{t('远端需要 Node.js')}</p>
          <p className="break-words text-ui-sm leading-5 text-qn-muted">
            {reason ? translateMessage(reason) : t('连接需要远端运行 Node.js 18 或更高版本。')}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {onRetry && <button type="button" className="qn-button-subtle" onClick={onRetry}>{t('重试连接')}</button>}
        <CopySshNodeInstallCommand message={message} />
        <button type="button" className="qn-button inline-flex items-center gap-1.5" onClick={onInstall}>
          <Download size={14} aria-hidden />
          {t('通过 SSH 安装')}
        </button>
        <FeedbackClose onClose={dismiss} />
      </div>
    </div>
  )
}
