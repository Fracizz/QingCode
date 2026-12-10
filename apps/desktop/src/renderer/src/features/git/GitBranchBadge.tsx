import { useEffect } from 'react'
import { GitBranch } from 'lucide-react'
import { Tip } from '../../components/primitives'
import { aheadBehindBadge, aheadBehindText, branchLabel, repoKey } from './gitModel'
import { startGitPolling, useGit } from './gitStore'

/** 状态栏/标题栏用的紧凑徽标：分支名 + ahead/behind，悬停显示完整文案。 */
export function GitBranchBadge({ targetId, cwd }: { targetId: string; cwd: string }) {
  const key = repoKey(targetId, cwd)
  const status = useGit((s) => s.repos[key]?.branchStatus)
  const refresh = useGit((s) => s.refreshBranch)
  const hasRepo = Boolean(status)

  useEffect(() => {
    void refresh(targetId, cwd)
  }, [targetId, cwd, refresh])

  useEffect(() => {
    // 普通目录只探测一次，仓库与 Git 面板共用一个计时器。
    if (hasRepo) return startGitPolling(targetId, cwd, 'badge')
  }, [hasRepo, targetId, cwd])

  if (!status) return null
  const { ahead, behind, upstream } = status
  const branch = branchLabel(status.branch)
  const badge = upstream && aheadBehindBadge(ahead, behind)

  return (
    <Tip label={upstream ? `${branch} · ${aheadBehindText(ahead, behind)}` : branch}>
      <span className="inline-flex min-w-0 max-w-40 items-baseline gap-1 rounded-md bg-qn-fg/5 px-1.5 py-0.5 text-ui-xs text-qn-muted @max-[30rem]:max-w-28"
        tabIndex={0}>
        <GitBranch size={12} className="shrink-0 self-center" aria-hidden />
        <span className="truncate font-mono">{branch}</span>
        {badge && <span className="shrink-0 font-mono text-qn-accent">{badge}</span>}
      </span>
    </Tip>
  )
}
