import { CalendarClock } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { t } from '@qn/codex-client'
import { defaultScheduleAccess, scheduleAccessModes, type ScheduleRun, type ScheduleSummary } from '@qn/protocol'
import { Modal } from '../../components/ui'
import { useCodex } from '../../store/codex'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { getAccessMode } from '../access/accessModel'
import { useSettings } from '../settings/settingsStore'
import { onServerEvt } from '../workspace/serverCall'
import {
  AGENTS, formatTime, kindLabels, reasons, scheduleCall, scheduleError, statuses, warmupText, type ScheduleProject,
} from './scheduleApi'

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
  const openRun = (run: ScheduleRun & { threadId: string }) => {
    const { threadId, agent } = run
    close()
    const targets = useTargets.getState()
    if (targets.selectedId !== targetId) targets.select(targetId)
    const codex = useCodex.getState()
    if (codex.currentTargetId !== targetId || codex.currentCwd !== cwd) {
      if (project) void useProjects.getState().select(project)
      else codex.setContext(targetId, cwd)
    }
    // 对话里的权限显示本次运行实际使用的档位：Codex 会话沿用定时运行时的沙箱与审批，
    // 显示成「请求批准」会让用户误以为后续发送受审批保护。旧记录按任务当前档位。
    const access = run.access ?? task.access ?? defaultScheduleAccess(agent)
    void codex.openThread(threadId, agent).then(() => {
      const state = useCodex.getState()
      if (!scheduleAccessModes(agent).includes(access)) return
      if (state.currentTargetId !== targetId || state.currentAgent !== agent || state.currentThreadId !== threadId) return
      const address = { targetId, agent, threadId }
      if (getAccessMode(state.access, address, useSettings.getState().settings.general.globalAccessModes) === access) return
      state.setAccessMode(address, state.access.draftRevision, access)
    })
  }
  return <Modal title={t('运行记录')} description={task.name} onClose={close}>
    {error && <p role="alert" className="text-qn-danger">{error}</p>}
    {!data && !error && <p className="text-qn-muted">{t('正在加载定时任务…')}</p>}
    {data?.length === 0 && <p className="text-qn-muted">{t('暂无运行记录')}</p>}
    {data && data.length > 0 && <ul className="divide-y divide-qn-card-divider rounded-xl bg-qn-card px-3 shadow-[var(--qn-card-shadow)]">
      {data.map((run: ScheduleRun) => <li key={run.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
        <div className="min-w-0">
          <p className="text-qn-text">{statuses[run.status]}</p>
          <p className="wrap-anywhere text-qn-muted">
            {formatTime(run.startedAt ?? run.scheduledAt ?? run.finishedAt!)} · {AGENTS[run.agent]}
            {run.kind && run.kind !== 'prompt' && <> · {kindLabels[run.kind]}</>}
            {run.reason && <> · {reasons[run.reason]}</>}
          </p>
          {run.warmup && <p className="wrap-anywhere text-qn-muted">{warmupText(run.warmup)}</p>}
        </div>
        {run.threadId && <button type="button" className="qn-button-subtle inline-flex items-center gap-1.5"
          onClick={() => openRun({ ...run, threadId: run.threadId! })}><CalendarClock size={14} />{t('打开对话')}</button>}
      </li>)}
    </ul>}
  </Modal>
}
