import { useEffect, useRef, useState } from 'react'
import { t } from '@qn/codex-client'
import type { ScheduleSummary } from '@qn/protocol'
import { LoadingIcon } from '../../components/LoadingIcon'
import { effortLabel } from '../../lib/models'
import { Modal } from '../../components/ui'
import { defaultScheduleAccess } from '@qn/protocol'
import {
  accessLabels, AGENTS, dayTimesText, formatTime, kindLabels, needsAttention, reasons, scheduleCall, scheduleError, statuses,
  warmupText, type ScheduleProject,
} from './scheduleApi'
import { ScheduleEditor } from './ScheduleEditor'
import { HistoryDialog } from './ScheduleHistory'
import { useMarkSchedulesSeen } from './scheduleSeen'
import { useSchedules } from './scheduleStore'

type Confirmation = { task: ScheduleSummary; action: 'runNow' | 'delete' }

/** 旧目标的任务没有档位字段，按该 Agent 的默认档位显示。 */
const accessOf = (task: ScheduleSummary) => task.access ?? defaultScheduleAccess(task.agent)

/** 重置卡任务没有下次运行时间，改为显示最近一张卡的过期时间。 */
function resetCreditState(task: ScheduleSummary): string {
  if (!task.enabled) return t('已暂停')
  if (task.resetCreditExpiresAt === undefined) return t('暂未读到重置卡')
  return task.resetCreditExpiresAt === null
    ? t('暂无会过期的重置卡') : t('最近一张将于 {time} 过期', { time: formatTime(task.resetCreditExpiresAt) })
}

/**
 * 一个目标上的任务卡片及其操作。项目面板只传当前项目的任务，集中管理页传筛选后的任务并显示所属项目。
 * busy 按目标计算：同一目标同时只运行一项定时任务。
 */
export function ScheduleTaskList({ targetId, tasks, busy, projectOf, showProject = false, layout = 'list', onChanged }: {
  targetId: string
  tasks: readonly ScheduleSummary[]
  busy: boolean
  projectOf: (task: ScheduleSummary) => ScheduleProject | undefined
  showProject?: boolean
  layout?: 'list' | 'grid'
  onChanged: () => void
}) {
  const list = useRef<HTMLDivElement>(null)
  useMarkSchedulesSeen(list, targetId, tasks, useSchedules((state) => state.byTarget[targetId]?.tasks))
  const [edit, setEdit] = useState<ScheduleSummary>()
  const [history, setHistory] = useState<ScheduleSummary>()
  const [confirmation, setConfirmation] = useState<Confirmation>()
  const [saving, setSaving] = useState(false)
  const [actionError, setActionError] = useState('')
  const [now, setNow] = useState(Date.now)
  const nextRateLimitReset = Math.min(...tasks.flatMap(({ rateLimitedUntil }) =>
    rateLimitedUntil !== null && rateLimitedUntil > now ? [rateLimitedUntil] : []))

  useEffect(() => {
    if (!Number.isFinite(nextRateLimitReset)) return
    // 额度重置时 daemon 可能没有任务变更，界面按已知时间更新。
    const delay = Math.min(2_147_483_647, Math.max(0, nextRateLimitReset - Date.now()))
    const timer = setTimeout(() => setNow(Date.now()), delay)
    return () => clearTimeout(timer)
  }, [nextRateLimitReset, now])

  // 项目已移除时，用目标机保存的任务路径继续暂停或删除遗留任务。
  const cwdOf = (task: ScheduleSummary) => projectOf(task)?.path ?? task.cwd

  async function mutate(action: () => Promise<unknown>): Promise<boolean> {
    setSaving(true)
    setActionError('')
    try {
      await action()
      onChanged()
      return true
    } catch (err) {
      setActionError(scheduleError(err))
      return false
    } finally {
      setSaving(false)
    }
  }

  const editProject = edit && projectOf(edit)
  return <>
    {actionError && !confirmation && <p role="alert" className="py-2 text-qn-danger">{actionError}</p>}
    <div ref={list} className={layout === 'grid' ? 'grid grid-cols-[repeat(auto-fill,minmax(18rem,1fr))] items-start gap-3' : 'space-y-3'}>
      {tasks.map((task) => {
        const project = projectOf(task)
        const untrusted = !project?.trusted
        const currentRun = task.activeRun ?? task.lastRun
        const { rateLimitedUntil } = task
        const rateLimited = rateLimitedUntil !== null && rateLimitedUntil > now
        return (
          <article key={task.id} data-attention={needsAttention(task) || undefined}
            className="space-y-2 rounded-xl bg-qn-card p-3 shadow-[var(--qn-card-shadow)]">
            <div className="flex flex-wrap items-start justify-between gap-1">
              <h3 className="min-w-0 wrap-anywhere font-medium text-qn-text">{task.name}</h3>
              <span className="text-ui-sm text-qn-muted">
                {AGENTS[task.agent]}
                {task.kind && task.kind !== 'prompt'
                  // 预热固定用临时对话和默认档位，重置卡任务不启动对话，都不必列对话方式与权限。
                  ? <> · {kindLabels[task.kind]}</>
                  : <>
                    {' · '}{task.threadId ? t('继续已有对话') : t('每次新建对话')}{' · '}
                    <span className={accessOf(task) === 'fullAccess' ? 'text-qn-warn' : undefined}>
                      {accessLabels[accessOf(task)]}
                    </span>
                  </>}
              </span>
            </div>
            {showProject && <p className="wrap-anywhere text-ui-sm text-qn-muted">
              {project
                ? <span data-qn-tip={project.path}>{project.name}</span>
                : <><span className="text-qn-warn">{t('项目已移除')}</span> · {task.cwd}</>}
            </p>}
            {task.model && <p className="wrap-anywhere text-ui-sm text-qn-muted">
              {task.effort ? t('{model} · 推理强度 {effort}', { model: task.model, effort: effortLabel(task.effort) }) : task.model}
            </p>}
            {task.kind === 'warmup' && task.cadence?.intervalHours && <p className="text-ui-sm text-qn-muted">
              {t('每 {hours} 小时一次', { hours: task.cadence.intervalHours })} · {dayTimesText(task.cadence)}
            </p>}
            {task.kind === 'resetCredit'
              ? <p className="text-ui-sm text-qn-muted">{resetCreditState(task)}</p>
              : <p className="text-ui-sm text-qn-muted">
                {task.enabled && task.nextRunAt !== null
                  ? t('下次运行 {time}', { time: formatTime(task.nextRunAt, task.cadence?.timeZone) }) : t('已暂停')}
                {task.enabled && task.nextRunAt !== null && <span className="block wrap-anywhere">{task.cadence?.timeZone}</span>}
              </p>}
            {currentRun && <p className={`flex items-center gap-1.5 text-ui-sm ${needsAttention(task) ? 'text-qn-warn' : 'text-qn-muted'}`}>
              {currentRun.status === 'running' && <LoadingIcon />}
              <span>{statuses[currentRun.status]}{currentRun.reason && <> · {reasons[currentRun.reason]}</>}</span>
            </p>}
            {currentRun?.warmup && <p className="wrap-anywhere text-ui-sm text-qn-muted">{warmupText(currentRun.warmup)}</p>}
            {rateLimited && <p className="text-ui-sm text-qn-warn">
              {t('额度预计于 {time} 恢复', { time: formatTime(rateLimitedUntil, task.cadence?.timeZone) })}
            </p>}
            {task.requiresManualResume && <p className="text-ui-sm text-qn-warn">{t('确认额度恢复后，请重新启用任务。')}</p>}
            <div className="flex flex-wrap gap-1">
              <button type="button" className="qn-button-subtle" onClick={() => setHistory(task)}>{t('运行记录')}</button>
              <button type="button" className="qn-button-subtle" disabled={saving || (untrusted && !task.enabled)} onClick={() => {
                void mutate(() => scheduleCall(targetId, 'schedule.setEnabled', { cwd: cwdOf(task), id: task.id, enabled: !task.enabled }))
              }}>{task.enabled ? t('暂停') : t('启用')}</button>
              {task.kind !== 'resetCredit' && <button type="button" className="qn-button-subtle"
                disabled={saving || untrusted || busy || rateLimited || task.requiresManualResume}
                onClick={() => { setActionError(''); setConfirmation({ task, action: 'runNow' }) }}>
                {t('立即运行')}
              </button>}
              <button type="button" className="qn-button-subtle" disabled={saving || untrusted || !!task.activeRun}
                onClick={() => setEdit(task)}>{t('编辑')}</button>
              <button type="button" className="qn-button-subtle" disabled={saving || !!task.activeRun}
                onClick={() => { setActionError(''); setConfirmation({ task, action: 'delete' }) }}>
                {t('删除')}
              </button>
            </div>
          </article>
        )
      })}
    </div>
    {edit && <ScheduleEditor task={edit} initialProject={editProject}
      projects={editProject?.trusted ? [editProject] : []}
      onClose={() => setEdit(undefined)} onSave={async (_, input) => {
        await scheduleCall(targetId, 'schedule.upsert', input)
        onChanged()
        setEdit(undefined)
      }} />}
    {history && <HistoryDialog targetId={targetId} project={projectOf(history)} task={history} close={() => setHistory(undefined)} />}
    {confirmation && <Modal title={confirmation.action === 'delete' ? t('删除定时任务') : t('立即运行')}
      onClose={saving ? undefined : () => setConfirmation(undefined)}
      footer={<div className="flex justify-end gap-2">
        <button type="button" className="qn-button-subtle" disabled={saving} onClick={() => setConfirmation(undefined)}>{t('取消')}</button>
        <button type="button" className="qn-button" disabled={saving} onClick={() => {
          void mutate(() => scheduleCall(targetId,
            confirmation.action === 'delete' ? 'schedule.delete' : 'schedule.runNow',
            { cwd: cwdOf(confirmation.task), id: confirmation.task.id })).then((ok) => {
            if (!ok) return
            setConfirmation(undefined)
            if (confirmation.action === 'runNow') setHistory(confirmation.task)
          })
        }}>{confirmation.action === 'delete' ? t('删除') : t('立即运行')}</button>
      </div>}>
      <p className="text-qn-text">{confirmation.task.name}</p>
      <p className="mt-2 text-qn-muted">{confirmation.action === 'delete'
        ? t('删除会移除任务及运行记录，已有 Agent 对话仍可在项目中查看。')
        : confirmation.task.kind === 'warmup'
          ? t('本次会新建一个临时对话发送最短提示词，启动额度窗口并消耗少量额度。')
          : confirmation.task.threadId
            ? t('本次会向所选对话发送提示词，并消耗你的 Agent 额度。')
            : t('本次会创建一个新对话，并消耗你的 Agent 额度。')}</p>
      {confirmation.action === 'runNow' && confirmation.task.kind !== 'warmup'
        && accessOf(confirmation.task) === 'fullAccess' && <p className="mt-2 text-qn-warn">
        {t('该任务使用完全访问，跳过审批直接改文件、运行命令并访问网络。')}
      </p>}
      {confirmation.action === 'runNow' && confirmation.task.agent === 'pi' && <p className="mt-2 text-qn-warn">{t('Pi 没有逐次审批，工具按 Pi 自身配置执行。')}</p>}
      {actionError && <p role="alert" className="mt-2 text-qn-danger">{actionError}</p>}
    </Modal>}
  </>
}
