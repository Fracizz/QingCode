import { useEffect, useState } from 'react'
import { t } from '@qn/codex-client'
import { ChevronDown, Folder, Plus, Trash2 } from 'lucide-react'
import type { AccountMachine, AccountMachineProjects, AccountProjectChoice } from '../../../shared/backendApi'
import { useProjects } from '../store/projects'
import { useTargets } from '../store/targets'
import { useUi } from '../store/ui'
import { IconButton } from './ui'

const COLLAPSED = 6

const topLevel = (projects: readonly { hidden?: boolean; groupId?: string }[] | undefined) =>
  projects?.filter((project) => !project.hidden && !project.groupId).length ?? 0

type Available = AccountMachineProjects['available']
export type ChooseProjects = (choice: AccountProjectChoice) => void

const label = (project: Available[number]) =>
  project.count ? t('{name}（{count} 个项目）', { name: project.name, count: project.count }) : project.name

/** 其他设备上的项目：点已添加的直接打开，没添加的可以随时加回来。没连接过的设备还没有记录，不显示。 */
export function DeviceProjects({ machine, busy, onChoose }: { machine: AccountMachine; busy: boolean; onChoose: ChooseProjects }) {
  const { projects, name } = machine
  const available = projects?.available ?? []
  return <>
    <AddedProjects targetId={machine.targetId!} name={name} />
    {available.length > 0 && <AvailableProjects name={name} projects={available} busy={busy} onChoose={onChoose}
      // 有电脑在用的机器由它自己决定项目列表，清掉也会补回去。
      canForget={!machine.desktopId} />}
  </>
}

function ProjectLabel({ project }: { project: Available[number] }) {
  return <>
    <span className="block break-words">{label(project)}</span>
    <span className="block break-all text-ui-sm text-qn-muted">{project.path}</span>
  </>
}

/** 那台设备上有、这台电脑没有添加的项目，默认收起。 */
function AvailableProjects({ name, projects, busy, canForget, onChoose }: {
  name: string; projects: Available; busy: boolean; canForget: boolean; onChoose: ChooseProjects
}) {
  const [open, setOpen] = useState(false)
  return (
    <div className="mt-2 pl-7">
      <button type="button" className="qn-button-subtle qn-button-sm flex items-center gap-1" aria-expanded={open}
        onClick={() => setOpen(!open)}>
        <ChevronDown size={14} className={`shrink-0 transition-transform ${open ? '' : '-rotate-90'}`} aria-hidden />
        {t('未添加的项目（{count}）', { count: projects.length })}
      </button>
      {open && <ul className="mt-1.5 max-h-56 space-y-1.5 overflow-y-auto" aria-label={t('{name} 上未添加的项目', { name })}>
        {projects.map((project) => (
          <li key={project.path} className="flex items-center gap-1.5">
            <div className="min-w-0 flex-1 text-ui"><ProjectLabel project={project} /></div>
            <button type="button" className="qn-button-subtle qn-button-sm flex shrink-0 items-center gap-1" disabled={busy}
              aria-label={t('添加 {name}', { name: project.name })} onClick={() => onChoose({ add: [project.path] })}>
              <Plus size={14} aria-hidden /> {t('添加')}
            </button>
            {canForget && <IconButton size="sm" danger disabled={busy} label={t('从设备的项目列表清除，手机上也不再显示。文件和其他电脑已添加的不受影响')}
              onClick={() => onChoose({ forget: [project.path] })}><Trash2 size={14} /></IconButton>}
          </li>
        ))}
      </ul>}
    </div>
  )
}

function AddedProjects({ targetId, name }: { targetId: string; name: string }) {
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
          : t('已加入账户。「{name}」已显示在侧栏，点击「同步全部项目」即可添加这台设备上的项目。', { name })}
    </p>
  )
}
