import { CircleX } from 'lucide-react'
import { formatStepDuration, itemDurationMs, subagentUsageLabel, t, toolTargetLabel, type WorkStep, type WorkTimeline } from '@qn/codex-client'
import { cn } from '../lib/cn'
import { ToolPages, statusTone } from './MessageToolDetails'
import { useMessageFileContext } from './useMessageFileContext'
import { workKindTone } from './WorkTime'

const GRID = 'grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_3.5rem] items-center gap-x-3'

function stepLabel({ item }: WorkStep, cwd: string | undefined): { name: string; target?: string } {
  if (item.kind === 'command') return { name: '', target: item.command.split('\n', 1)[0] || t('（命令）') }
  if (item.kind === 'subagent') return { name: item.name || item.role || item.title }
  return { name: item.toolDetails?.name ?? item.type, target: toolTargetLabel(item.toolDetails?.target, cwd) }
}

function isFailed({ item }: WorkStep): boolean {
  return (item.kind === 'command' && !!item.exitCode) || statusTone(item.status ?? '') === 'danger'
}

function StepRow({ step, totalMs, cwd }: { step: WorkStep; totalMs: number; cwd?: string }) {
  const { item, kind, startMs, endMs } = step
  const { name, target } = stepLabel(step, cwd)
  // 转入后台的步骤只记录了启动过程，条形不代表它的运行时长。
  const background = item.kind !== 'other' && item.background
  const duration = formatStepDuration(itemDurationMs(item) ?? endMs - startMs)
  const failed = isFailed(step)
  const left = Math.min(startMs / totalMs * 100, 99.5)
  return (
    <div className={cn(GRID, 'min-h-6 rounded-md px-1.5 hover:bg-qn-hover')} data-work-step={item.id} data-qn-tip-size="compact" data-qn-tip={[
      [name, target].filter(Boolean).join(' '),
      t('开始于 {start}', { start: formatStepDuration(startMs) }),
      background ? t('已转入后台') : t('用时 {duration}', { duration }),
      item.kind === 'subagent' && subagentUsageLabel(item.usage && { ...item.usage, durationMs: undefined }),
      failed && t('失败'),
    ].filter(Boolean).join('\n')}>
      <span className="min-w-0 truncate text-qn-muted">
        {failed && <CircleX size={12} className="me-1 inline-block align-[-1.5px] text-qn-danger" role="img" aria-label={t('失败')} />}
        {name && <span className="text-qn-text">{name}</span>}
        {name && target && ' '}
        {target && <code className="font-mono text-ui-xs">{target}</code>}
      </span>
      <span className="relative h-2" aria-hidden>
        <span className={cn('absolute inset-y-0 min-w-[3px] rounded-sm', workKindTone(kind))}
          style={{ left: `${left}%`, width: `${Math.max(0, (endMs - startMs) / totalMs * 100)}%`, maxWidth: `${100 - left}%` }} />
      </span>
      <span className="text-end text-ui-xs tabular-nums text-qn-muted">{background ? t('后台') : duration}</span>
    </div>
  )
}

/** 一轮里每个步骤何时开始、持续多久。空白处是思考、回复和等待，重叠的条形是并行执行。 */
export function WorkTimelineChart({ timeline }: { timeline: WorkTimeline }) {
  const cwd = useMessageFileContext()?.cwd
  const { totalMs, steps } = timeline
  return (
    <section aria-label={t('步骤时间线')} className="-mx-1.5 mt-2 text-ui-sm">
      <div className={cn(GRID, 'px-1.5 pb-1 text-ui-xs tabular-nums text-qn-muted')} aria-hidden>
        <span>{t('{count} 个步骤', { count: steps.length })}</span>
        <span className="flex justify-between"><span>0</span><span>{formatStepDuration(totalMs / 2)}</span><span>{formatStepDuration(totalMs)}</span></span>
        <span />
      </div>
      <ToolPages items={steps} className="qn-scroll max-h-80 overflow-y-auto"
        renderItem={(step) => <StepRow key={step.item.id} step={step} totalMs={totalMs} cwd={cwd} />} />
    </section>
  )
}
