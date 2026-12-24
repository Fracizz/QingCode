import { formatStepDuration, t, type WorkTime } from '@qn/codex-client'
import { cn } from '../lib/cn'

/** 太短的一轮拆开看没有意义。 */
export const WORK_TIME_MIN_MS = 10_000

/** 顺序和颜色固定，某一类没有时也不让其他类换色。三种步骤的颜色与表格转图的前三列相同。 */
const KINDS = [
  ['thinking', 'bg-qn-outline'],
  ['command', 'bg-qn-accent'],
  ['tool', 'bg-qn-avatar-3'],
  ['subagent', 'bg-[color-mix(in_srgb,var(--color-qn-avatar-11)_85%,var(--color-qn-text))]'],
] as const satisfies readonly (readonly [keyof WorkTime, string])[]

export function workKindTone(kind: (typeof KINDS)[number][0]): string {
  return KINDS.find(([name]) => name === kind)![1]
}

function kindLabel(kind: (typeof KINDS)[number][0]): string {
  switch (kind) {
    // 工具之外的时间分不清是在思考、写回复还是等用户审批。
    case 'thinking': return t('思考、回复与等待')
    case 'command': return t('命令')
    case 'tool': return t('其他工具')
    case 'subagent': return t('子代理')
  }
}

const parts = (time: WorkTime) => KINDS.flatMap(([kind, tone]) => time[kind] > 0
  ? [{ kind, tone, ms: time[kind], label: kindLabel(kind), duration: formatStepDuration(time[kind]) }] : [])

const approvalNote = (time: WorkTime) => time.includesApproval ? t('步骤用时包含等待审批的时间') : undefined

/** 「工作了 2m 1s」旁的时间条，悬停可看各类用时。 */
export function WorkTimeBar({ time }: { time: WorkTime }) {
  const segments = parts(time)
  return (
    <span role="img" aria-label={segments.map(({ label, duration }) => `${label} ${duration}`).join(', ')}
      data-qn-tip={[...segments.map(({ label, duration }) => `${label}  ${duration}`), approvalNote(time)].filter(Boolean).join('\n')}
      className="mx-1.5 inline-flex h-5 w-24 shrink-0 items-center">
      <span className="flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full">
        {/* 占比再小也留出看得见的宽度。 */}
        {segments.map(({ kind, tone, ms }) => <span key={kind} className={cn('min-w-1 basis-0', tone)} style={{ flexGrow: ms }} />)}
      </span>
    </span>
  )
}

/** 展开后在顶部列出各类用时，颜色与时间条对应。 */
export function WorkTimeLegend({ time }: { time: WorkTime }) {
  return (
    <ul className="flex w-fit flex-wrap gap-x-4 gap-y-1 text-ui-sm text-qn-muted" aria-label={t('本轮用时')} data-qn-tip={approvalNote(time)}>
      {parts(time).map(({ kind, tone, label, duration }) => (
        <li key={kind} className="inline-flex items-center gap-1.5">
          <span className={cn('size-2 shrink-0 rounded-sm', tone)} aria-hidden />
          {label}
          <span className="tabular-nums text-qn-text">{duration}</span>
        </li>
      ))}
    </ul>
  )
}
