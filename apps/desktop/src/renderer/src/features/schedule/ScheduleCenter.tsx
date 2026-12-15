import { ArrowLeft, Plus, RotateCw } from 'lucide-react'
import { useMemo, useState } from 'react'
import { t } from '@qn/codex-client'
import { Select, type SelectGroup } from '../../components/primitives'
import { targetDisplayName } from '../../components/targetName'
import { EmptyState, IconButton } from '../../components/ui'
import { cn } from '../../lib/cn'
import { transitionLayout } from '../../lib/viewTransition'
import { useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { useTargets } from '../../store/targets'
import { matchesStatus, needsAttention, scheduleCall, type StatusFilter } from './scheduleApi'
import { ScheduleEditor } from './ScheduleEditor'
import { useSchedules } from './scheduleStore'
import { ScheduleTaskList } from './ScheduleTaskList'
import { useScheduleProjects } from './useScheduleProjects'

const REMOVED = 'removed'

/** 主区的定时任务集中管理页：按目标分组列出所有已连接目标上的任务。 */
export function ScheduleCenter() {
  const targets = useTargets((state) => state.targets)
  const states = useTargets((state) => state.states)
  const byTarget = useSchedules((state) => state.byTarget)
  const load = useSchedules((state) => state.load)
  const { visible, trusted, projectOf } = useScheduleProjects()
  const currentTargetId = useCodex((state) => state.currentTargetId)
  const currentCwd = useCodex((state) => state.currentCwd)
  const [projectFilter, setProjectFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [creating, setCreating] = useState(false)

  const ready = targets.filter((target) => states[target.id]?.state === 'ready')
  const offline = targets.filter((target) => states[target.id]?.state !== 'ready')
  const hasRemoved = ready.some((target) => byTarget[target.id]?.tasks?.some((task) => !projectOf(target.id, task)))
  const currentProject = trusted.find((project) => project.targetId === currentTargetId && currentCwd &&
    projectOf(project.targetId, { cwd: currentCwd })?.id === project.id)

  const projectGroups = useMemo<SelectGroup[]>(() => [
    { options: [{ value: 'all', label: t('全部项目') }, ...(hasRemoved ? [{ value: REMOVED, label: t('已移除的项目') }] : [])] },
    ...ready.map((target) => ({
      label: targetDisplayName(target),
      options: visible.filter((project) => project.targetId === target.id)
        .map((project) => ({ value: project.id, label: <span className="block truncate">{project.name}</span>, description: project.path })),
    })).filter((group) => group.options.length > 0),
  ], [hasRemoved, ready, visible])

  const sections = ready.map((target) => {
    const entry = byTarget[target.id]
    const all = entry?.tasks ?? []
    const tasks = all.filter((task) => {
      const project = projectOf(target.id, task)
      if (projectFilter === REMOVED ? project : projectFilter !== 'all' && project?.id !== projectFilter) return false
      return matchesStatus(task, statusFilter)
    }).sort((a, b) => {
      // 需处理的在前，项目已移除的遗留任务在后，其余按项目名和任务名排序。
      const pa = projectOf(target.id, a)
      const pb = projectOf(target.id, b)
      return Number(needsAttention(b)) - Number(needsAttention(a)) || Number(!pa) - Number(!pb) ||
        (pa?.name ?? a.cwd).localeCompare(pb?.name ?? b.cwd) || a.name.localeCompare(b.name)
    })
    return { target, entry, tasks, busy: all.some((task) => task.activeRun) }
  })
  const total = sections.reduce((sum, { entry }) => sum + (entry?.tasks?.length ?? 0), 0)
  const shown = sections.reduce((sum, { tasks }) => sum + tasks.length, 0)
  const refreshing = ready.some((target) => byTarget[target.id]?.loading)
  const filtered = projectFilter !== 'all' || statusFilter !== 'all'

  return <section className="qn-scroll flex min-h-0 min-w-0 flex-1 flex-col overflow-auto" aria-label={t('定时任务')}>
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-6 py-5 text-ui">
      <header className="flex items-center gap-2">
        <IconButton className="-ml-2" label={t('返回对话')}
          onClick={() => transitionLayout('view', () => useDock.getState().setView('chat'))}>
          <ArrowLeft size={15} aria-hidden />
        </IconButton>
        <div className="min-w-0 flex-1">
          <h1 className="text-lg font-semibold text-qn-text">{t('定时任务')}</h1>
          <p className="text-ui-sm text-qn-muted">{t('集中查看所有已连接目标上的定时任务。调度在目标机执行。')}</p>
        </div>
        <button type="button" className="qn-button inline-flex shrink-0 items-center gap-1.5" disabled={!trusted.length}
          onClick={() => setCreating(true)}>
          <Plus size={14} />{t('新建任务')}
        </button>
      </header>

      <div className="flex flex-wrap items-center gap-2">
        <Select aria-label={t('项目')} value={projectFilter} onValueChange={setProjectFilter} groups={projectGroups}
          className="w-64 max-w-full" />
        <Select aria-label={t('状态')} value={statusFilter} onValueChange={(value) => setStatusFilter(value as StatusFilter)}
          className="w-44" options={[
            { value: 'all', label: t('全部状态') }, { value: 'attention', label: t('需要处理') },
            { value: 'enabled', label: t('已启用') }, { value: 'paused', label: t('已暂停') },
          ]} />
        <span className="text-ui-sm text-qn-muted">{t('{shown} / {total} 项', { shown, total })}</span>
        <IconButton label={t('刷新')} disabled={!ready.length} aria-busy={refreshing}
          onClick={() => { for (const target of ready) void load(target.id) }}>
          <RotateCw size={15} className={cn(refreshing && 'animate-spin motion-reduce:animate-none')} aria-hidden />
        </IconButton>
      </div>

      {!trusted.length && ready.length > 0 && <p className="text-qn-muted">{t('新建定时任务需要已连接且受信任的项目。')}</p>}
      {offline.length > 0 && <p className="text-ui-sm text-qn-muted">
        {t('以下目标未连接，连接后显示其定时任务：{names}', { names: offline.map(targetDisplayName).join('、') })}
      </p>}

      {!ready.length ? <EmptyState>{t('连接目标后即可查看定时任务。')}</EmptyState>
        : sections.every(({ entry }) => entry?.tasks && !entry.error) && shown === 0
          ? <EmptyState>{filtered && total > 0 ? t('没有符合筛选条件的任务。') : t('还没有定时任务。')}</EmptyState>
          : sections.map(({ target, entry, tasks, busy }) => {
            if (!entry?.error && entry?.tasks && tasks.length === 0) return null
            return <section key={target.id} className="space-y-2" aria-label={targetDisplayName(target)}>
              <h2 className="text-ui-sm font-medium text-qn-muted">{targetDisplayName(target)}</h2>
              {entry?.error && <p role="alert" className="text-qn-danger">{entry.error}</p>}
              {!entry?.tasks && !entry?.error && <p className="text-qn-muted">{t('正在加载定时任务…')}</p>}
              {tasks.length > 0 && <ScheduleTaskList targetId={target.id} tasks={tasks} busy={busy} layout="grid" showProject
                projectOf={(task) => projectOf(target.id, task)} onChanged={() => void load(target.id)} />}
            </section>
          })}
    </div>
    {creating && <ScheduleEditor projects={trusted} initialProject={currentProject} onClose={() => setCreating(false)}
      onSave={async (project, input) => {
        await scheduleCall(project.targetId, 'schedule.upsert', input)
        void load(project.targetId)
        setCreating(false)
      }} />}
  </section>
}
