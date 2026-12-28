import { useEffect, useRef, type RefObject } from 'react'
import { create } from 'zustand'
import type { ScheduleSummary } from '@qn/protocol'
import { resultAttentionRun, type SeenRuns } from './scheduleApi'

const STORAGE_KEY = 'qn:schedule-seen-runs'
const HANDLED_KEY = 'qn:schedule-handled-runs'

function read(key: string): SeenRuns {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '{}')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).flatMap(([targetId, runs]) =>
      Array.isArray(runs) ? [[targetId, runs.filter((id): id is string => typeof id === 'string')]] : []))
  } catch {
    return {}
  }
}

function record(key: string, runs: SeenRuns, targetId: string, ids: string[], all: readonly ScheduleSummary[]): SeenRuns {
  const previous = runs[targetId] ?? []
  const fresh = ids.filter((id) => !previous.includes(id))
  if (!fresh.length) return runs
  const current = new Set(all.map(resultAttentionRun))
  const updated = { ...runs, [targetId]: [...previous.filter((id) => current.has(id)), ...fresh] }
  try {
    localStorage.setItem(key, JSON.stringify(updated))
  } catch {
    // 存储不可用时只在本次运行内生效。
  }
  return updated
}

type SeenState = {
  /** 各目标上已查看过的异常运行；同一任务再次失败会产生新的运行 ID，角标重新出现。 */
  runs: SeenRuns
  /** 只有用户主动标记的失败才从「需要处理」移除。 */
  handled: SeenRuns
  markHandled: (targetId: string, task: ScheduleSummary, all: readonly ScheduleSummary[]) => void
  /** shown 是界面上看得到的任务，all 是该目标的全部任务，用于清掉不再需要的记录。 */
  markSeen: (targetId: string, shown: readonly ScheduleSummary[], all: readonly ScheduleSummary[]) => void
}

export const useScheduleSeen = create<SeenState>((set, get) => ({
  runs: read(STORAGE_KEY),
  handled: read(HANDLED_KEY),
  markSeen: (targetId, shown, all) => {
    const ids = shown.flatMap((task) => resultAttentionRun(task) ?? [])
    const runs = record(STORAGE_KEY, get().runs, targetId, ids, all)
    if (runs !== get().runs) set({ runs })
  },
  markHandled: (targetId, task, all) => {
    const id = resultAttentionRun(task)
    if (id === undefined || task.lastRun?.status !== 'failed') return
    set({
      runs: record(STORAGE_KEY, get().runs, targetId, [id], all),
      handled: record(HANDLED_KEY, get().handled, targetId, [id], all),
    })
  },
}))

/** 列表真正显示在前台窗口时才算看过：被终端或设置页盖住、窗口失焦时保留角标。 */
export function useMarkSchedulesSeen(
  ref: RefObject<HTMLElement | null>, targetId: string, shown: readonly ScheduleSummary[], all: readonly ScheduleSummary[] | null | undefined,
): void {
  const visible = useRef(false)
  const mark = useRef(() => {})
  useEffect(() => {
    mark.current = () => {
      if (visible.current && document.hasFocus()) useScheduleSeen.getState().markSeen(targetId, shown, all ?? shown)
    }
    mark.current()
  }, [targetId, shown, all])

  useEffect(() => {
    const element = ref.current
    if (!element || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      visible.current = entries.at(-1)?.isIntersecting ?? false
      mark.current()
    })
    const onFocus = () => mark.current()
    observer.observe(element)
    window.addEventListener('focus', onFocus)
    return () => {
      observer.disconnect()
      window.removeEventListener('focus', onFocus)
    }
  }, [ref])
}
