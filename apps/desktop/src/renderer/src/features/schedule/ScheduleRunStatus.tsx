import { CircleAlert, CircleCheck, CircleMinus, CircleX, type LucideIcon } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { ScheduleRun, ScheduleRunStatus } from '@qn/protocol'
import { LoadingIcon } from '../../components/LoadingIcon'
import { cn } from '../../lib/cn'
import { reasons, statuses } from './scheduleApi'

// 没有真正运行的几种结果不算异常，用中性色，免得和失败抢眼。
const NEUTRAL: [LucideIcon, string] = [CircleMinus, 'text-qn-muted']
const ICONS: Record<Exclude<ScheduleRunStatus, 'running'>, [LucideIcon, string]> = {
  waiting: [CircleAlert, 'text-qn-warn'], rateLimited: [CircleAlert, 'text-qn-warn'],
  succeeded: [CircleCheck, 'text-qn-ok'], failed: [CircleX, 'text-qn-danger'],
  interrupted: NEUTRAL, skipped: NEUTRAL, missed: NEUTRAL,
}

const TEXT: Partial<Record<ScheduleRunStatus, string>> = { waiting: 'text-qn-warn', failed: 'text-qn-danger' }

/** 任务行与运行记录共用：图标、状态和原因，suffix 放时间等补充信息。 */
export function ScheduleRunStatusText({ run, handled, suffix, className }: {
  run: ScheduleRun; handled?: boolean; suffix?: string; className?: string
}) {
  const [Icon, tone] = run.status === 'running' ? [null, ''] : ICONS[run.status]
  return <span className={cn('flex min-w-0 items-start gap-1.5', className)}>
    <span className="grid h-lh w-3.5 shrink-0 place-items-center">
      {Icon ? <Icon size={14} className={handled ? 'text-qn-muted' : tone} aria-hidden /> : <LoadingIcon />}
    </span>
    <span className="min-w-0 wrap-anywhere">
      <span className={handled ? 'text-qn-muted' : TEXT[run.status]}>
        {statuses[run.status]}{handled ? <> · {t('已处理')}</> : run.reason && <> · {reasons[run.reason]}</>}
      </span>
      {suffix && <span className="text-qn-muted"> · {suffix}</span>}
    </span>
  </span>
}
