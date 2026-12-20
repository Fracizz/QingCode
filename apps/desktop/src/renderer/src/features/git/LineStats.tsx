import { cn } from '../../lib/cn'

/** 增删行数。为 0 的一侧不显示；二进制和未统计的文件没有数字。 */
export function LineStats({
  added,
  removed,
  className,
  tip,
}: {
  added: number | null | undefined
  removed: number | null | undefined
  className?: string
  tip?: string
}) {
  if (!added && !removed) return null
  return (
    <span className={cn('flex shrink-0 gap-1 font-mono text-ui-xs tabular-nums', className)} data-qn-tip={tip}>
      {!!added && <span className="text-qn-git-ok">+{added}</span>}
      {!!removed && <span className="text-qn-git-danger">−{removed}</span>}
    </span>
  )
}
