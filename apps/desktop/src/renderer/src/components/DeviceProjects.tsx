import { useEffect, useState } from 'react'
import { t } from '@qn/codex-client'
import { Folder } from 'lucide-react'
import type { AccountMachine } from '../../../shared/backendApi'
import { useProjects } from '../store/projects'
import { useTargets } from '../store/targets'
import { useUi } from '../store/ui'

const COLLAPSED = 6

const topLevel = (projects: readonly { hidden?: boolean; groupId?: string }[] | undefined) =>
  projects?.filter((project) => !project.hidden && !project.groupId).length ?? 0

/** 其他设备上的项目，点一下直接在这台电脑上打开。没连接过的设备还没有记录，不显示。 */
export function DeviceProjects({ targetId, name }: { targetId: string; name: string }) {
  const list = useProjects((state) => state.byTarget[targetId])
  const [expanded, setExpanded] = useState(false)
  useEffect(() => {
    if (!useProjects.getState().byTarget[targetId]) void useProjects.getState().load(targetId)
  }, [targetId])
  const projects = (list?.projects ?? []).filter((project) => !project.hidden && !project.groupId)
    .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
  if (!projects.length) return null
  const shown = expanded ? projects : projects.slice(0, COLLAPSED)
  return (
    <ul className="mt-2 flex flex-wrap gap-1.5 pl-7" aria-label={t('{name} 上的项目', { name })}>
      {shown.map((project) => (
        <li key={project.id} className="min-w-0">
          <button type="button" className="qn-button-subtle qn-button-sm flex max-w-56 items-center gap-1.5"
            onClick={() => useUi.getState().requestProjectOpen(project)}>
            <Folder size={14} className="shrink-0 text-qn-muted" aria-hidden />
            <span className="truncate">{project.name}</span>
          </button>
        </li>
      ))}
      {projects.length > shown.length && <li>
        <button type="button" className="qn-button-subtle qn-button-sm" onClick={() => setExpanded(true)}>
          {t('还有 {count} 个', { count: projects.length - shown.length })}
        </button>
      </li>}
    </ul>
  )
}

/** 刚加入账户时告诉用户，发出链接的那台电脑的项目到哪里去找。 */
export function JoinedNotice({ machine }: { machine: AccountMachine }) {
  const targetId = machine.targetId!
  const { name } = machine
  const failed = useTargets((state) => state.states[targetId]?.state === 'error')
  const count = useProjects((state) => topLevel(state.byTarget[targetId]?.projects))
  return (
    <p role="status" className={`text-ui-sm ${failed ? 'text-qn-warn' : 'text-qn-ok'}`}>
      {failed ? t('已加入账户，但暂时连不上「{name}」。请确认它在线，再点它右侧的「打开」。', { name })
        : count ? t('已加入账户。「{name}」上的 {count} 个项目已显示在侧栏，可以直接使用。', { name, count })
          : t('已加入账户。「{name}」已显示在侧栏，那边的项目会一起出现。', { name })}
    </p>
  )
}
