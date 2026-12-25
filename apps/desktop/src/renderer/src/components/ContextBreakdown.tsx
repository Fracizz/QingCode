import { ChevronRight } from 'lucide-react'
import { formatContextPercent, formatContextWindowTokens, t, type ContextBreakdown, type ContextCategory } from '@qn/codex-client'

const GRID = 'grid grid-cols-[minmax(0,2fr)_minmax(0,1.5fr)_4rem_2.5rem] items-center gap-x-2 tabular-nums'

function CategoryRow({ category, largest }: { category: ContextCategory; largest: number }) {
  const { name, tokens, percent, details } = category
  const row = <>
    <span className="flex min-w-0 items-center gap-1">
      <span className="truncate" data-qn-tip={name}>{name}</span>
      {details.length > 0 && <ChevronRight size={12} aria-hidden className="shrink-0 text-qn-dim transition-transform group-open:rotate-90" />}
    </span>
    {/* 名称和数值已写在两侧，条形只用来比较大小，按最大的一类缩放。 */}
    <span className="h-1.5" aria-hidden>
      <span className="block h-full min-w-[3px] rounded-sm bg-qn-accent" style={{ width: `${tokens / largest * 100}%` }} />
    </span>
    <span className="text-end">{formatContextWindowTokens(tokens)}</span>
    <span className="text-end text-ui-xs text-qn-muted">{percent !== null && formatContextPercent(percent)}</span>
  </>
  if (!details.length) return <li className={`${GRID} min-h-6`}>{row}</li>
  return (
    <li>
      <details className="qn-details group">
        <summary className={`${GRID} min-h-6 list-none rounded-md hover:bg-qn-hover [&::-webkit-details-marker]:hidden`}>{row}</summary>
        <ul className="space-y-0.5 pb-1 ps-3 text-ui-xs text-qn-muted">
          {details.map((part) => (
            <li key={part.name} className="flex justify-between gap-3 pe-12">
              <span className="min-w-0 truncate" data-qn-tip={part.name}>{part.label}</span>
              <span className="shrink-0 tabular-nums">{formatContextWindowTokens(part.tokens)}</span>
            </li>
          ))}
        </ul>
      </details>
    </li>
  )
}

/** 上下文由哪些内容占用，从多到少排列。 */
export function ContextBreakdownSection({ breakdown }: { breakdown: ContextBreakdown }) {
  const { used, reserved, deferred, usageTitle } = breakdown
  const title = usageTitle ?? t('占用构成')
  const notes = [
    reserved > 0 && t('压缩预留 {count}', { count: formatContextWindowTokens(reserved) }),
    deferred > 0 && t('按需加载 {count}，未占用上下文', { count: formatContextWindowTokens(deferred) }),
  ].filter(Boolean)
  return (
    <section className="space-y-1" aria-label={title}>
      <h3 className="font-medium">{title}
        {!usageTitle && <span className="ml-2 text-ui-xs font-normal text-qn-muted">{t('估算')}</span>}
      </h3>
      <ul>{used.map((category) => <CategoryRow key={category.id} category={category} largest={used[0]!.tokens} />)}</ul>
      {notes.length > 0 && <p className="text-ui-xs text-qn-muted">{notes.join(' · ')}</p>}
    </section>
  )
}
