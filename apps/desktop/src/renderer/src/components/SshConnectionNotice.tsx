import { useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { t } from '@qn/codex-client'
import type { TargetStateEvent } from '../../../shared/backendApi'
import { useTargets } from '../store/targets'
import { FeedbackAction } from './FeedbackRow'
import { targetDisplayName } from './targetName'
import { ErrorNote } from './ui'

export function SshConnectionNotice({ onOpenConnections }: { onOpenConnections: () => void }) {
  const [dismissed, setDismissed] = useState(() => new Map<string, TargetStateEvent>())
  const failures = useTargets(useShallow(({ targets, states }) => targets.filter((target) => {
    const status = states[target.id]
    return target.kind === 'ssh' && status?.state === 'error' && status !== dismissed.get(target.id)
  })))

  if (failures.length === 0) return null
  const message = failures.length === 1
    ? t('无法连接到「{name}」', { name: targetDisplayName(failures[0]!) })
    : t('{count} 台 SSH 主机连接失败', { count: failures.length })

  return (
    <ErrorNote message={message} variant="inline" className="text-ui"
      actions={<FeedbackAction className="px-1 underline underline-offset-2" onClick={onOpenConnections}>{t('查看连接')}</FeedbackAction>}
      onClose={() => {
        const { states } = useTargets.getState()
        const next = new Map(dismissed)
        for (const { id } of failures) {
          const status = states[id]
          if (status?.state === 'error') next.set(id, status)
        }
        setDismissed(next)
      }} />
  )
}
