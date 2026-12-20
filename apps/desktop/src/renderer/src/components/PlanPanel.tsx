import { useState } from 'react'
import { Check, ChevronRight, Circle, CircleDot, ListChecks } from 'lucide-react'
import { planProgress, t, type PlanView } from '@qn/codex-client'
import { cn } from '../lib/cn'
import { CHAT_CONTENT_WIDTH_CLASS } from '../lib/layout'
import { Collapse } from './Collapse'
import { LoadingIcon } from './LoadingIcon'

/** 每步一格放得下的步骤数，再多就改成连续的进度条。 */
const MAX_SEGMENTS = 12

/** 数字已写在旁边，这里只让人一眼看出做到哪一步。 */
function PlanSegments({ steps }: { steps: PlanView['steps'] }) {
  const share = (status: PlanView['steps'][number]['status']) => ({ width: `${steps.filter((item) => item.status === status).length / steps.length * 100}%` })
  if (steps.length > MAX_SEGMENTS) {
    return <span className="flex h-1 w-20 shrink-0 overflow-hidden rounded-full bg-qn-fg/15" aria-hidden>
      <span className="bg-qn-ok" style={share('completed')} />
      <span className="bg-qn-accent" style={share('inProgress')} />
    </span>
  }
  return <span className="flex w-20 shrink-0 gap-0.5" aria-hidden>
    {steps.map((item, index) => <span key={index} className={cn('h-1 min-w-0 flex-1 rounded-full',
      item.status === 'completed' ? 'bg-qn-ok' : item.status === 'inProgress' ? 'bg-qn-accent' : 'bg-qn-fg/15')} />)}
  </span>
}

/** 当前会话最新的计划 / TODO 清单，默认收起只显示进度与当前步骤。 */
export function PlanPanel({ plan, running, contentWidthClassName = CHAT_CONTENT_WIDTH_CLASS.default }: {
  plan: PlanView | undefined
  /** 轮次运行中时，进行中的步骤显示转圈。 */
  running: boolean
  contentWidthClassName?: string
}) {
  const [expanded, setExpanded] = useState(false)
  if (!plan?.steps.length) return null
  const { done, total, current } = planProgress(plan)
  return (
    <div className="shrink-0 px-6 pb-1">
      <section
        aria-label={t('任务清单')}
        className={cn('mx-auto rounded-lg bg-qn-panel px-3 py-1.5 text-ui-sm', contentWidthClassName)}
      >
        <button
          type="button"
          aria-expanded={expanded}
          className="group/disclosure flex min-h-6 w-full items-center gap-1.5 rounded-md text-left text-qn-muted outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
          onClick={() => setExpanded((value) => !value)}
        >
          <ListChecks size={14} className="shrink-0" aria-hidden />
          <span className="shrink-0">{t('任务清单 {done}/{total}', { done, total })}</span>
          <PlanSegments steps={plan.steps} />
          <span className="min-w-0 flex-1 truncate text-qn-text">{!expanded && (current?.step ?? t('全部完成'))}</span>
          <ChevronRight size={14} className="shrink-0 transition-transform group-hover/disclosure:text-qn-text group-aria-expanded/disclosure:rotate-90" aria-hidden />
        </button>
        <Collapse open={expanded}>
          {plan.explanation && <p className="wrap-anywhere pt-1 text-qn-muted">{plan.explanation}</p>}
          <ol className="qn-scroll mt-1 max-h-40 space-y-0.5 overflow-y-auto">
            {plan.steps.map((item, index) => (
              <li key={index} className="flex items-start gap-1.5 py-0.5">
                <span className="mt-0.5 shrink-0" role="img"
                  aria-label={item.status === 'completed' ? t('已完成') : item.status === 'inProgress' ? t('进行中') : t('未开始')}>
                  {item.status === 'completed' ? <Check size={13} className="text-qn-ok" />
                    : item.status === 'inProgress' ? (running ? <LoadingIcon size={13} /> : <CircleDot size={13} className="text-qn-brand" />)
                      : <Circle size={13} className="text-qn-dim" />}
                </span>
                <span className={cn('min-w-0 wrap-anywhere', item.status === 'completed' ? 'text-qn-muted line-through' : 'text-qn-text')}>
                  {item.step}
                </span>
              </li>
            ))}
          </ol>
        </Collapse>
      </section>
    </div>
  )
}
