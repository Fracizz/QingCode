import { useEffect, useRef, type RefObject } from 'react'
import { create } from 'zustand'
import type { ScheduleSummary } from '@qn/protocol'
import { resultAttentionRun, type SeenRuns } from './scheduleApi'

const STORAGE_KEY = 'qn:schedule-seen-runs'

function read(): SeenRuns {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).flatMap(([targetId, runs]) =>
      Array.isArray(runs) ? [[targetId, runs.filter((id): id is string => typeof id === 'string')]] : []))
  } catch {
    return {}
  }
}

type SeenState = {
  /** 各目标上已查看过的异常运行；同一任务再次失败会产生新的运行 ID，角标重新出现。 */
  runs: SeenRuns
  /** shown 是界面上看得到的任务，all 是该目标的全部任务，用于清掉不再需要的记录。 */
  markSeen: (targetId: string, shown: readonly ScheduleSummary[], all: readonly ScheduleSummary[]) => void
}

export const useScheduleSeen = create<SeenState>((set, get) => ({
  runs: read(),
  markSeen: (targetId, shown, all) => {
    const ids = (tasks: readonly ScheduleSummary[]) => tasks.flatMap((task) => resultAttentionRun(task) ?? [])
    const previous = get().runs[targetId] ?? []
    const fresh = ids(shown).filter((id) => !previous.includes(id))
    if (!fresh.length) return
    const current = new Set(ids(all))
    const runs = { ...get().runs, [targetId]: [...previous.filter((id) => current.has(id)), ...fresh] }
    set({ runs })
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(runs))
    } catch {
      // 存储不可用时只在本次运行内生效。
    }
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
