import { cn } from '../lib/cn'

export function StatusDot({ className, title }: { className: string; title?: string }) {
  return (
    <span
      data-qn-tip={title}
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      className={cn('qn-status-dot size-1.5 shrink-0 rounded-full motion-reduce:animate-none', className)}
    />
  )
}
