import { Folder, FolderGit2, Monitor, Server } from 'lucide-react'
import { basename, projectPathKey, t } from '@qn/codex-client'
import { GitBranchBadge, useGitBranchStatus } from '../features/git'
import { useSetting } from '../features/settings/settingsStore'
import { AgentCliUpdateStatus } from '../features/updates/AgentCliUpdateStatus'
import { LandedBadge } from '../features/workspace/LandedBadge'
import { targetDotClass, targetStateLabel } from '../lib/targetStatus'
import { useProjects } from '../store/projects'
import { useTargets } from '../store/targets'
import { StatusDot } from './StatusDot'
import { TargetMetrics } from './TargetMetrics'
import { targetDisplayName } from './targetName'

/**
 * 主聊底栏与终端对话底栏共用的目标信息：连接状态、目标名、工作目录、Git 分支和资源占用。
 * 外层需提供 @container，窄宽度下路径缩成简名、内存缩成百分比。
 */
export function TargetStatusItems({ targetId, project, cwd, active, running, compact = false, cliUpdates = false }: {
  targetId: string | null
  project?: { path: string; name: string; targetId: string }
  cwd?: string | null
  /** 面板不可见时不轮询分支和资源 */
  active: boolean
  /** 当前对话是否在运行，结束时立即重读合入状态 */
  running?: boolean
  /** 只留目标和资源占用：并入终端快捷键栏时用，路径与分支由 CLI 自己的状态栏显示，避免重复 */
  compact?: boolean
  /** 显示 Agent CLI 更新入口：它不分目标，同一窗口只在一处可见的底栏显示，避免主聊与终端底栏重复 */
  cliUpdates?: boolean
}) {
  const target = useTargets((s) => s.targets.find((item) => item.id === targetId))
  const targetState = useTargets((s) => s.states[targetId ?? '']?.state ?? 'idle')
  const TargetIcon = target && target.kind !== 'local' ? Server : Monitor
  const live = active && !!targetId && targetState === 'ready'
  const showMetrics = useSetting((settings) => settings.general.showResourceMetrics)
  const currentProject = project?.targetId === targetId ? project : undefined
  const directory = cwd || currentProject?.path
  const branchStatus = useGitBranchStatus(live && !compact ? targetId : null, directory ?? null)
  // 合入状态只允许查询已信任的项目目录，独立工作区作为项目打开后同样适用。
  const showLanded = useProjects((s) => s.projects.some((item) => item.targetId === targetId && item.trusted && item.path === directory))
  const root = branchStatus?.root
  const path = root || directory
  const DirectoryIcon = root ? FolderGit2 : Folder
  const directoryName = path && currentProject && projectPathKey(path) === projectPathKey(currentProject.path)
    ? currentProject.name : path && (basename(path) || path)

  const hostTip = target && (compact && directory ? `${targetDisplayName(target)} · ${directory}` : targetDisplayName(target))

  return (
    <>
      <span className="flex min-w-0 max-w-40 items-baseline gap-1.5 @max-[30rem]:max-w-28" data-qn-tip={hostTip}>
        <StatusDot className={`self-center ${targetDotClass[targetState]}`} title={targetStateLabel[targetState]} />
        <TargetIcon size={13} className="shrink-0 self-center" aria-hidden />
        <span className="truncate text-qn-text">{target ? targetDisplayName(target) : t('未选择目标')}</span>
      </span>
      {/* 空间不足时先压缩路径，主机名和分支保持完整。 */}
      {path && !compact && (
        <span className="flex min-w-0 shrink-[999] items-baseline gap-1.5 @max-[30rem]:max-w-28" data-qn-tip={root ? `${t('Git 工作区')}\n${root}` : path}>
          <DirectoryIcon size={13} className="shrink-0 self-center" aria-hidden />
          <span className="truncate font-mono @max-[30rem]:hidden">{path}</span>
          <span className="hidden truncate @max-[30rem]:inline">{directoryName}</span>
        </span>
      )}
      {branchStatus && (
        <span className="inline-flex min-w-0 items-baseline gap-1.5">
          <GitBranchBadge status={branchStatus} />
          {live && showLanded && targetId && directory && (
            <LandedBadge place="status" targetId={targetId} cwd={directory} git={branchStatus} running={running} />
          )}
        </span>
      )}
      {live && showMetrics && target && <TargetMetrics key={targetId} targetId={targetId!} />}
      {active && cliUpdates && <AgentCliUpdateStatus />}
    </>
  )
}
