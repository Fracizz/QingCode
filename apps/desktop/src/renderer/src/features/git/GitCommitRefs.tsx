import type { GitCommitRef } from '@qn/protocol'
import { CircleDot, Cloud, GitBranch, Tag, type LucideIcon } from 'lucide-react'
import { cn } from '../../lib/cn'
import { commitRefLabel, sortCommitRefs } from './gitModel'

const MAX_SHOWN = 2

// 四类同时用图标和颜色区分。除当前分支外，名称用正文色，保证在各主题的悬停底色上对比度足够。
const styles: Record<'current' | 'branch' | 'remote' | 'tag', { icon: LucideIcon; chip: string; tone: string }> = {
  current: { icon: CircleDot, chip: 'bg-qn-brand/14 font-medium text-qn-brand', tone: 'text-qn-brand' },
  branch: { icon: GitBranch, chip: 'bg-qn-accent/12 text-qn-text', tone: 'text-qn-git-accent' },
  remote: { icon: Cloud, chip: 'bg-qn-fg/[0.06] text-qn-text', tone: 'text-qn-muted' },
  tag: { icon: Tag, chip: 'bg-qn-warn/12 text-qn-text', tone: 'text-qn-git-warn' },
}
const styleOf = (ref: GitCommitRef) => styles[ref.current || ref.kind === 'head' ? 'current' : ref.kind]

/** 提交标题前的分支和标签标记，最多占标题行的 45%。窄栏里只有第一个显示名称，其余留图标。 */
export function GitCommitRefs({ refs }: { refs: GitCommitRef[] }) {
  const sorted = sortCommitRefs(refs)
  const rest = sorted.length - MAX_SHOWN
  return (
    <span className="flex max-w-[45%] shrink-0 items-center gap-1 text-ui-2xs leading-4">
      {sorted.slice(0, MAX_SHOWN).map((ref, index) => {
        const { icon: Icon, chip, tone } = styleOf(ref)
        return (
          <span
            key={`${ref.kind}:${ref.name}`}
            data-ref-kind={ref.current ? 'current' : ref.kind}
            data-qn-tip={commitRefLabel(ref)}
            className={cn('flex min-w-0 max-w-40 items-center gap-0.5 rounded-sm px-1', index > 0 && '@max-[17rem]:shrink-0', chip)}
          >
            <Icon size={10} className={cn('shrink-0', tone)} />
            <span className={cn('truncate', index > 0 && '@max-[17rem]:hidden')}>{ref.name}</span>
          </span>
        )
      })}
      {rest > 0 && (
        <span
          className="shrink-0 rounded-sm bg-qn-fg/[0.06] px-1 tabular-nums text-qn-text"
          data-qn-tip={sorted.map(commitRefLabel).join('\n')}
        >
          +{rest}
        </span>
      )}
    </span>
  )
}
