import { useEffect, useState } from 'react'
import { Network } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { Project } from '../../../../shared/backendApi'
import { LoadingIcon } from '../../components/LoadingIcon'
import { MenuItem, MenuSub, MenuSubContent, MenuSubTrigger } from '../../components/primitives'
import { targetDisplayName } from '../../components/targetName'
import { friendlyError } from '../../lib/errors'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { findRelatedProjects, type RelatedProject } from './relatedProjects'

/** 项目菜单「其他主机上的同一仓库」：展开时按 Git 远端地址查找，点击切换过去。 */
export function RelatedProjectsMenu({ project, onOpenTarget }: { project: Project; onOpenTarget: (targetId: string) => void }) {
  return (
    <MenuSub>
      <MenuSubTrigger icon={<Network size={14} />}>{t('其他主机上的同一仓库')}</MenuSubTrigger>
      <MenuSubContent className="qn-scroll max-h-[min(28rem,var(--radix-dropdown-menu-content-available-height))] max-w-80 overflow-y-auto">
        <RelatedItems project={project} onOpenTarget={onOpenTarget} />
      </MenuSubContent>
    </MenuSub>
  )
}

function RelatedItems({ project, onOpenTarget }: { project: Project; onOpenTarget: (targetId: string) => void }) {
  const targets = useTargets((state) => state.targets)
  const [related, setRelated] = useState<RelatedProject[] | null>(null)
  const [problem, setProblem] = useState<string | null>(null)

  useEffect(() => {
    const lookup = new AbortController()
    void findRelatedProjects(project, lookup.signal).then((value) => {
      if (!lookup.signal.aborted) setRelated(value.related)
    }).catch((error: unknown) => {
      if (!lookup.signal.aborted) setProblem(friendlyError(error, t('读取其他主机的项目失败')))
    })
    return () => lookup.abort()
    // 子菜单每次展开都会重新挂载，只按展开时的项目查找一次。
  }, [project.id])

  if (problem) return <p role="status" className="px-2.5 py-1.5 text-ui-sm text-qn-muted">{problem}</p>
  if (!related) {
    return (
      <p role="status" className="flex items-center gap-2 px-2.5 py-1.5 text-ui-sm text-qn-muted">
        <LoadingIcon size={14} />{t('正在查找其他主机上的项目…')}
      </p>
    )
  }
  if (!related.length) return <p role="status" className="px-2.5 py-1.5 text-ui-sm text-qn-muted">{t('没有找到同一仓库的项目')}</p>
  return related.map(({ project: item, ready }) => {
    const target = targets.find(({ id }) => id === item.targetId)
    return (
      <MenuItem key={item.id} hint={ready ? undefined : t('未连接')} data-qn-tip={item.path} onSelect={() => {
        onOpenTarget(item.targetId)
        void useProjects.getState().select(item)
      }}>
        {target ? targetDisplayName(target) : item.targetId} · {item.name}
      </MenuItem>
    )
  })
}
