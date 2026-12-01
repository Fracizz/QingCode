import { CalendarClock } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { t } from '@qn/codex-client'
import type { AgentKind, ScheduleRun, ScheduleSummary } from '@qn/protocol'
import { Modal } from '../../components/ui'
import { useCodex } from '../../store/codex'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { onServerEvt } from '../workspace/serverCall'
import { AGENTS, formatTime, reasons, scheduleCall, scheduleError, statuses, type ScheduleProject } from './scheduleApi'

function useScheduleData<T>(targetId: string, load: () => Promise<T>) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState('')
  const revision = useRef(0)
  const refresh = useCallback(() => {
    const latest = ++revision.current
    void load().then((result) => {
      if (revision.current !== latest) return
      setData(result)
      setError('')
    }, (err: unknown) => {
      if (revision.current === latest) setError(scheduleError(err))
    })
  }, [load])
  useEffect(() => {
    refresh()
    const unsubscribe = onServerEvt('schedule.changed', (id) => { if (id === targetId) refresh() })
    return () => {
      ++revision.current
      unsubscribe()
    }
  }, [refresh, targetId])
  return { data, error, refresh }
}

/** project 缺省表示任务所属项目已从本机移除，此时按任务路径切换会话上下文。 */
export function HistoryDialog({ targetId, project, task, close }: {
  targetId: string; project?: ScheduleProject; task: ScheduleSummary; close: () => void
}) {
  const cwd = project?.path ?? task.cwd
  const load = useCallback(() => scheduleCall(targetId, 'schedule.runs', { id: task.id, cwd }), [targetId, task.id, cwd])
  const { data, error } = useScheduleData(targetId, load)
  const openRun = (threadId: string, agent: AgentKind) => {
    close()
    const targets = useTargets.getState()
    if (targets.selectedId !== targetId) targets.select(targetId)
    const codex = useCodex.getState()
    if (codex.currentTargetId !== targetId || codex.currentCwd !== cwd) {
      if (project) void useProjects.getState().select(project)
      else codex.setContext(targetId, cwd)
    }
    void codex.openThread(threadId, agent)
  }
  return <Modal title={t('运行记录')} description={task.name} onClose={close}>
    {error && <p role="alert" className="text-qn-danger">{error}</p>}
    {!data && !error && <p className="text-qn-muted">{t('正在加载定时任务…')}</p>}
    {data?.length === 0 && <p className="text-qn-muted">{t('暂无运行记录')}</p>}
    {data && data.length > 0 && <ul className="divide-y divide-qn-card-divider rounded-xl bg-qn-card px-3 shadow-[var(--qn-card-shadow)]">
      {data.map((run: ScheduleRun) => <li key={run.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
        <div>
          <p className="text-qn-text">{statuses[run.status]}</p>
          <p className="text-qn-muted">
            {formatTime(run.startedAt ?? run.scheduledAt ?? run.finishedAt!)} · {AGENTS[run.agent]}
            {run.reason && <> · {reasons[run.reason]}</>}
          </p>
        </div>
        {run.threadId && <button type="button" className="qn-button-subtle inline-flex items-center gap-1.5"
          onClick={() => openRun(run.threadId!, run.agent)}><CalendarClock size={14} />{t('打开对话')}</button>}
      </li>)}
    </ul>}
  </Modal>
}
