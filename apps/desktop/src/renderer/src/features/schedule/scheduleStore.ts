import { useEffect, useRef } from 'react'
import { create } from 'zustand'
import type { ScheduleSummary } from '@qn/protocol'
import { BackendCallError } from '../../lib/backend'
import { transitionLayout } from '../../lib/viewTransition'
import { useDock } from '../../store/dock'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { isTerminalDockExpanded, useTerminalDock } from '../terminal/dockState'
import { onServerEvt } from '../workspace/serverCall'
import { scheduleCall, scheduleError } from './scheduleApi'

export type TargetSchedules = { tasks: ScheduleSummary[] | null; error: string | null; loading: boolean }

type SchedulesState = {
  /** 每个已连接目标上的全部定时任务；集中管理页、项目面板和侧栏角标共用。 */
  byTarget: Record<string, TargetSchedules>
  load: (targetId: string) => Promise<void>
  clear: (targetId: string) => void
}

const EMPTY: TargetSchedules = { tasks: null, error: null, loading: false }

/** 新目标一次列出全部任务；旧目标要求项目路径，退回逐个已知项目读取。 */
export async function listTargetSchedules(targetId: string): Promise<ScheduleSummary[]> {
  try {
    return await scheduleCall(targetId, 'schedule.list', {})
  } catch (error) {
    if (!(error instanceof BackendCallError) || error.code !== 'params') throw error
    if (!useProjects.getState().byTarget[targetId]) await useProjects.getState().load(targetId)
    const projects = useProjects.getState().byTarget[targetId]?.projects ?? []
    const results = await Promise.allSettled(projects.map((project) =>
      scheduleCall(targetId, 'schedule.list', { cwd: project.path })))
    if (projects.length && results.every((result) => result.status === 'rejected')) throw error
    const tasks = new Map<string, ScheduleSummary>()
    for (const result of results) {
      if (result.status === 'fulfilled') for (const task of result.value) tasks.set(task.id, task)
    }
    return [...tasks.values()]
  }
}

export const useSchedules = create<SchedulesState>((set) => {
  const revisions = new Map<string, number>()
  const patch = (targetId: string, value: Partial<TargetSchedules>) => set((state) => ({
    byTarget: { ...state.byTarget, [targetId]: { ...(state.byTarget[targetId] ?? EMPTY), ...value } },
  }))
  return {
    byTarget: {},
    load: async (targetId) => {
      const revision = (revisions.get(targetId) ?? 0) + 1
      revisions.set(targetId, revision)
      patch(targetId, { loading: true })
      try {
        const tasks = await listTargetSchedules(targetId)
        if (revisions.get(targetId) === revision) patch(targetId, { tasks, error: null, loading: false })
      } catch (error) {
        if (revisions.get(targetId) === revision) patch(targetId, { error: scheduleError(error), loading: false })
      }
    },
    clear: (targetId) => {
      // 让进行中的请求失效，断开的目标不再计入角标。
      revisions.set(targetId, (revisions.get(targetId) ?? 0) + 1)
      set((state) => {
        if (!(targetId in state.byTarget)) return state
        const byTarget = { ...state.byTarget }
        delete byTarget[targetId]
        return { byTarget }
      })
    },
  }
})

/** 在应用根部挂载一次：目标连上后读取任务，断开时清空，收到变更事件时刷新。 */
export function useScheduleSync(): void {
  const ready = useTargets((state) => Object.entries(state.states)
    .filter(([, value]) => value?.state === 'ready').map(([id]) => id).sort().join('\n'))
  const previouslyReady = useRef(new Set<string>())

  useEffect(() => {
    const ids = new Set(ready ? ready.split('\n') : [])
    const store = useSchedules.getState()
    for (const id of ids) if (!previouslyReady.current.has(id)) void store.load(id)
    for (const id of Object.keys(store.byTarget)) if (!ids.has(id)) store.clear(id)
    previouslyReady.current = ids
  }, [ready])

  useEffect(() => {
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const unsubscribe = onServerEvt('schedule.changed', (targetId) => {
      // 一次提交会为每个受影响的项目各发一次事件，合并后只刷新一次。
      clearTimeout(timers.get(targetId))
      timers.set(targetId, setTimeout(() => {
        timers.delete(targetId)
        if (useTargets.getState().states[targetId]?.state === 'ready') void useSchedules.getState().load(targetId)
      }, 50))
    })
    return () => {
      unsubscribe()
      for (const timer of timers.values()) clearTimeout(timer)
    }
  }, [])
}

/**
 * 切到主区的定时任务集中管理页；打开对话或新建对话时由会话 store 切回对话视图。
 * 终端最大化（终端对话）盖住主区时先隐藏面板，否则点了看不到管理页。
 * 不收成底部面板：那是当前会话的终端对话，留在管理页下方会与之并存。
 * 最大化偏好保留，从侧栏回到该对话或再次打开终端时原样恢复。
 */
export function openScheduleCenter(): void {
  const expanded = isTerminalDockExpanded()
  if (useDock.getState().view === 'schedules' && !expanded) return
  transitionLayout('content', () => {
    if (expanded) useTerminalDock.getState().close()
    useDock.getState().setView('schedules')
  })
}
