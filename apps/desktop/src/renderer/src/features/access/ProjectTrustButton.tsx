import { useState } from 'react'
import { isPathUntrusted, t } from '@qn/codex-client'
import { TrustProjectDialog } from '../../components/TrustProjectDialog'
import { Tip } from '../../components/primitives'
import { projectListOf, useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { AccessButton } from './AccessMenu'

/** Hub 导入的项目默认未信任。先确认目标和目录，信任生效后才挂载权限菜单。 */
export function ProjectTrustButton({ targetId, cwd, disabled }: {
  targetId: string
  cwd: string
  disabled: boolean
}) {
  const projects = useProjects((state) => projectListOf(state, targetId).projects)
  const targetName = useTargets((state) => state.targets.find((item) => item.id === targetId)?.name)
  const [confirm, setConfirm] = useState<string | null>(null)
  // 项目组和成员都未信任时，先展示最接近会话的目录，每个目录单独确认。
  const project = projects.filter((item) => !item.trusted && isPathUntrusted([item.path], cwd))
    .sort((a, b) => b.path.length - a.path.length)[0]
  const key = project && JSON.stringify([targetId, project.id, project.path])
  const label = t('访问模式：{mode}', { mode: t('{mode}（{reason}）', { mode: t('请求批准'), reason: t('项目未信任') }) })
  return (
    <>
      <Tip label={label} align="start">
        <AccessButton aria-label={label} aria-haspopup="dialog" disabled={disabled || !key}
          onClick={() => key && setConfirm(key)} />
      </Tip>
      {project && confirm === key && !disabled && (
        <TrustProjectDialog paths={[`${targetName || targetId} · ${project.path}`]} onClose={() => setConfirm(null)}
          onChoose={(trusted) => {
            setConfirm(null)
            if (trusted) void useProjects.getState().setTrusted(project, true)
          }} />
      )}
    </>
  )
}
