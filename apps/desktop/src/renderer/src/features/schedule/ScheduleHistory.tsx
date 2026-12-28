import { MessageSquare } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { formatDuration, t } from '@qn/codex-client'
import { defaultScheduleAccess, scheduleAccessModes, type ScheduleRun, type ScheduleSummary } from '@qn/protocol'
import { Badge, EmptyState, Modal } from '../../components/ui'
import { useCodex } from '../../store/codex'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { getAccessMode } from '../access/accessModel'
import { useSettings } from '../settings/settingsStore'
import { onServerEvt } from '../workspace/serverCall'
import {
  AGENTS, describeTime, formatTime, kindLabels, runTime, scheduleCall, scheduleError, warmupText, type ScheduleProject,
} from './scheduleApi'
import { ScheduleName } from './ScheduleName'
import { ScheduleRunStatusText } from './ScheduleRunStatus'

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

/**
 * 打开某次运行的对话，必要时先切到所在目标和项目。
 * project 缺省表示任务所属项目已从本机移除，此时按任务路径切换会话上下文。
 */
export function openScheduleRun(
  targetId: string, project: ScheduleProject | undefined, task: ScheduleSummary, run: ScheduleRun & { threadId: string },
): void {
  const { threadId, agent } = run
  const cwd = project?.path ?? task.cwd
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

export function HistoryDialog({ targetId, project, task, close }: {
  targetId: string; project?: ScheduleProject; task: ScheduleSummary; close: () => void
}) {
  const cwd = project?.path ?? task.cwd
  const load = useCallback(() => scheduleCall(targetId, 'schedule.runs', { id: task.id, cwd }), [targetId, task.id, cwd])
  const { data, error } = useScheduleData(targetId, load)
  return <Modal title={t('运行记录')} description={<ScheduleName targetId={targetId} task={task} />} onClose={close}>
    {error && <p role="alert" className="text-qn-danger">{error}</p>}
    {!data && !error && <EmptyState>{t('正在加载…')}</EmptyState>}
    {data?.length === 0 && <EmptyState>{t('暂无运行记录')}</EmptyState>}
    {data && data.length > 0 && <ul className="divide-y divide-qn-card-divider rounded-xl bg-qn-card px-3 shadow-[var(--qn-card-shadow)]">
      {data.map((run) => {
        const at = runTime(run)
        return <li key={run.id} className="flex items-center justify-between gap-3 py-2.5">
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-start gap-2">
              <ScheduleRunStatusText run={run} className="text-qn-text" />
              {/* 任务改过类型或 Agent 时，旧记录与当前设置不同才需要标出。 */}
              {(run.kind ?? 'prompt') !== (task.kind ?? 'prompt') && <Badge>{kindLabels[run.kind ?? 'prompt']}</Badge>}
            </div>
            <p className="pl-5 wrap-anywhere text-ui-sm text-qn-muted">
              {at !== null && <span data-qn-tip={formatTime(at)}>{describeTime(at)}</span>}
              {run.startedAt !== null && run.finishedAt !== null && <> · {t('用时 {duration}', { duration: formatDuration(run.finishedAt - run.startedAt) })}</>}
              {run.agent !== task.agent && <> · {AGENTS[run.agent]}</>}
            </p>
            {run.warmup && <p className="pl-5 wrap-anywhere text-ui-sm text-qn-muted">{warmupText(run.warmup)}</p>}
          </div>
          {run.threadId && <button type="button" className="qn-button-subtle qn-button-sm inline-flex shrink-0 items-center gap-1.5"
            onClick={() => { close(); openScheduleRun(targetId, project, task, { ...run, threadId: run.threadId! }) }}>
            <MessageSquare size={14} aria-hidden />{t('打开对话')}
          </button>}
        </li>
      })}
    </ul>}
  </Modal>
}
