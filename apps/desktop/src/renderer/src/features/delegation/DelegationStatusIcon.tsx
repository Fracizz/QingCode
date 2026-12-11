// 派发任务的状态图标：与侧栏会话行同一套图形（转圈、琥珀提醒、绿勾、红色失败）。
import { CircleAlert, CircleCheck, CirclePause, ShieldAlert } from 'lucide-react'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { LoadingIcon } from '../../components/LoadingIcon'
import { Tip } from '../../components/primitives'
import { statusLabel } from './delegationModel'

export function DelegationStatusIcon({ status, size = 13, decorative = false }: {
  status: DelegatedTask['status']; size?: number; decorative?: boolean
}) {
  const icon = status === 'starting' || status === 'running' ? <LoadingIcon />
    : status === 'waiting' ? <ShieldAlert size={size} className="text-qn-warn" aria-hidden />
      : status === 'completed' ? <CircleCheck size={size} className="text-qn-ok" aria-hidden />
        : status === 'failed' ? <CircleAlert size={size} className="text-qn-danger" aria-hidden />
          : <CirclePause size={size} className="text-qn-muted" aria-hidden />
  if (decorative) return <span className="flex size-(--qn-tree-icon-size) shrink-0 items-center justify-center" aria-hidden>{icon}</span>
  const label = statusLabel(status)
  return (
    <Tip label={label}>
      <span className="flex size-(--qn-tree-icon-size) shrink-0 items-center justify-center" role="img" aria-label={label}>{icon}</span>
    </Tip>
  )
}
