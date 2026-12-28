import { ChevronRight } from 'lucide-react'
import { formatContextPercent, formatContextWindowTokens, t, type ContextBreakdown, type ContextCategory } from '@qn/codex-client'

function CategoryRow({ category }: { category: ContextCategory }) {
  const { name, tokens, percent, details } = category
  const count = formatContextWindowTokens(tokens)
  const row = <>
    <span className="min-w-0 truncate" data-qn-tip={name}>{name}</span>
    {details.length > 0 && <ChevronRight size={12} aria-hidden className="shrink-0 text-qn-dim transition-transform group-open:rotate-90" />}
    <span className="ms-auto shrink-0 tabular-nums text-qn-muted" data-qn-tip={count}>{percent === null ? count : formatContextPercent(percent)}</span>
  </>
  if (!details.length) return <li className="flex min-h-6 items-center gap-1">{row}</li>
  return (
    <li>
      <details className="qn-details group">
        <summary className="flex min-h-6 list-none items-center gap-1 rounded-md hover:bg-qn-hover [&::-webkit-details-marker]:hidden">{row}</summary>
        <ul className="space-y-0.5 pb-1 ps-3 text-ui-xs text-qn-muted">
          {details.map((part) => (
            <li key={part.name} className="flex justify-between gap-3">
              <span className="min-w-0 truncate" data-qn-tip={part.name}>{part.label}</span>
              <span className="shrink-0 tabular-nums">{formatContextWindowTokens(part.tokens)}</span>
            </li>
          ))}
        </ul>
      </details>
    </li>
  )
}

/** 上下文由哪些内容占用，从多到少排列。只列占比，悬停可看 Token 数。 */
export function ContextBreakdownSection({ breakdown: { used, deferred } }: { breakdown: ContextBreakdown }) {
  return (
    <section aria-label={t('占用构成')}>
      <ul>{used.map((category) => <CategoryRow key={category.id} category={category} />)}</ul>
      {deferred > 0 && <p className="pt-1 text-ui-xs text-qn-muted">{t('按需加载 {count}，未占用上下文', { count: formatContextWindowTokens(deferred) })}</p>}
    </section>
  )
}
