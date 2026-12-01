import { useEffect, useMemo } from 'react'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { isProjectTask, type ScheduleProject } from './scheduleApi'
import type { ScheduleSummary } from '@qn/protocol'

/** 已连接目标上的项目；visible 用于选择器，all 含隐藏项目，用来给任务找归属。 */
export function useScheduleProjects() {
  const targets = useTargets((state) => state.targets)
  const states = useTargets((state) => state.states)
  const projectLists = useProjects((state) => state.byTarget)
  const loadProjects = useProjects((state) => state.load)

  useEffect(() => {
    for (const target of targets) {
      if (states[target.id]?.state === 'ready' && !useProjects.getState().byTarget[target.id]) void loadProjects(target.id)
    }
  }, [loadProjects, states, targets])

  return useMemo(() => {
    const all: ScheduleProject[] = targets.flatMap((target) => states[target.id]?.state === 'ready'
      ? (projectLists[target.id]?.projects ?? []).map((project) => ({ ...project, targetName: target.name })) : [])
    const visible = all.filter((project) => !project.hidden)
    const projectOf = (targetId: string, task: Pick<ScheduleSummary, 'cwd'>) =>
      all.find((project) => project.targetId === targetId && isProjectTask(task, project))
    return { all, visible, trusted: visible.filter(({ trusted }) => trusted), projectOf }
  }, [projectLists, states, targets])
}
