import { CalendarClock, Plus, RotateCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { t } from '@qn/codex-client'
import { IconButton } from '../../components/ui'
import { useProjects } from '../../store/projects'
import { isSamePath, toWorkspaceRoot } from '../explorer/treeModel'
import { isProjectTask, scheduleCall } from './scheduleApi'
import { ScheduleEditor } from './ScheduleEditor'
import { openScheduleCenter, useSchedules } from './scheduleStore'
import { ScheduleTaskList } from './ScheduleTaskList'
import { useScheduleProjects } from './useScheduleProjects'

/** 工作区停靠栏里的项目入口：只看当前项目的任务，全部任务在集中管理页。 */
export function SchedulePanel({ targetId, cwd }: { targetId?: string; cwd?: string }) {
  const { visible, trusted } = useScheduleProjects()
  const workspaceProjectId = useProjects((state) => state.targetId === targetId ? state.selectedId : null)
  const schedules = useSchedules((state) => targetId ? state.byTarget[targetId] : undefined)
  const load = useSchedules((state) => state.load)
  const [creating, setCreating] = useState(false)

  // 打开面板时重新读取一次，事件丢失时也能看到最新状态。
  useEffect(() => { if (targetId) void load(targetId) }, [load, targetId])

  const current = visible.find((project) => project.targetId === targetId && project.id === workspaceProjectId) ??
    visible.find((project) => cwd && project.targetId === targetId && isSamePath(cwd, toWorkspaceRoot(project.path)))
  const tasks = current ? schedules?.tasks?.filter((task) => isProjectTask(task, current)) : undefined
  const busy = !!schedules?.tasks?.some((task) => task.activeRun)

  return <section className="flex min-h-0 flex-1 flex-col" aria-label={t('定时任务')}>
    <div className="flex items-center gap-2 px-3 pt-3">
      <p className="min-w-0 flex-1 truncate text-ui text-qn-text" data-qn-tip={current?.path}>
        {current ? current.name : t('未选择项目')}
      </p>
      <button type="button" className="qn-button inline-flex shrink-0 items-center gap-1.5"
        disabled={!trusted.length} onClick={() => setCreating(true)}>
        <Plus size={14} />{t('新建任务')}
      </button>
    </div>
    <div className="flex items-center justify-between gap-2 px-3 py-1">
      <button type="button" className="qn-button-subtle inline-flex min-w-0 items-center gap-1.5" onClick={openScheduleCenter}>
        <CalendarClock size={14} className="shrink-0" /><span className="truncate">{t('查看全部定时任务')}</span>
      </button>
      {current && targetId && <IconButton size="sm" label={t('刷新')} onClick={() => void load(targetId)}><RotateCw size={14} /></IconButton>}
    </div>
    <div className="qn-scroll min-h-0 flex-1 overflow-auto px-3 py-2 text-ui">
      {!current && <p className="py-2 text-qn-muted">{t('在左侧选择项目后查看它的定时任务。')}</p>}
      {current && schedules?.error && <p role="alert" className="py-2 text-qn-danger">{schedules.error}</p>}
      {current && !current.trusted && <p className="py-2 text-qn-warn">{t('仅受信任的项目可以保存或运行定时任务')}</p>}
      {current && !tasks && !schedules?.error && <p className="py-2 text-qn-muted">{t('正在加载定时任务…')}</p>}
      {tasks?.length === 0 && <p className="py-3 text-qn-muted">{t('当前项目没有定时任务')}</p>}
      {current && targetId && tasks && tasks.length > 0 && <ScheduleTaskList targetId={targetId} tasks={tasks} busy={busy}
        projectOf={() => current} onChanged={() => void load(targetId)} />}
    </div>
    {!trusted.length && <p className="px-3 py-2 text-ui text-qn-muted">{t('新建定时任务需要已连接且受信任的项目。')}</p>}
    {creating && <ScheduleEditor projects={trusted} initialProject={current} onClose={() => setCreating(false)}
      onSave={async (project, input) => {
        await scheduleCall(project.targetId, 'schedule.upsert', input)
        void load(project.targetId)
        setCreating(false)
      }} />}
  </section>
}
