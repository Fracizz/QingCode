import { Folder, Monitor, Server } from 'lucide-react'
import { t } from '@qn/codex-client'
import { GitBranchBadge } from '../features/git'
import { useSetting } from '../features/settings/settingsStore'
import { AgentCliUpdateStatus } from '../features/updates/AgentCliUpdateStatus'
import { targetDotClass, targetStateLabel } from '../lib/targetStatus'
import { useTargets } from '../store/targets'
import { StatusDot } from './StatusDot'
import { TargetMetrics } from './TargetMetrics'
import { targetDisplayName } from './targetName'

/**
 * 主聊底栏与终端对话底栏共用的目标信息：连接状态、目标名、项目路径、Git 分支和资源占用。
 * 外层需提供 @container，窄宽度下路径缩成项目名、内存缩成百分比。
 */
export function TargetStatusItems({ targetId, project, active, compact = false, cliUpdates = false }: {
  targetId: string | null
  project?: { path: string; name: string; targetId: string }
  /** 面板不可见时不轮询分支和资源 */
  active: boolean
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

  return (
    <>
      <span className="flex min-w-0 max-w-40 items-baseline gap-1.5 @max-[30rem]:max-w-28" data-qn-tip={target ? (compact && project ? `${targetDisplayName(target)} · ${project.path}` : targetDisplayName(target)) : undefined}>
        <StatusDot className={`self-center ${targetDotClass[targetState]}`} title={targetStateLabel[targetState]} />
        <TargetIcon size={13} className="shrink-0 self-center" aria-hidden />
        <span className="truncate text-qn-text">{target ? targetDisplayName(target) : t('未选择目标')}</span>
      </span>
      {project && !compact && (
        <span className="flex min-w-0 items-baseline gap-1.5 @max-[30rem]:max-w-28" data-qn-tip={project.path}>
          <Folder size={13} className="shrink-0 self-center" aria-hidden />
          <span className="truncate font-mono @max-[30rem]:hidden">{project.path}</span>
          <span className="hidden truncate @max-[30rem]:inline">{project.name}</span>
        </span>
      )}
      {live && !compact && project?.targetId === targetId && <GitBranchBadge targetId={targetId!} cwd={project.path} />}
      {live && showMetrics && <TargetMetrics key={targetId} targetId={targetId!} />}
      {active && cliUpdates && <AgentCliUpdateStatus />}
    </>
  )
}
