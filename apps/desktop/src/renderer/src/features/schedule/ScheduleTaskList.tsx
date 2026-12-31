import { Check, ChevronRight, History, MessageSquare, MoreHorizontal, Pencil, Play, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { t } from '@qn/codex-client'
import { defaultScheduleAccess, scheduleAccessModes, type ScheduleRun, type ScheduleSummary } from '@qn/protocol'
import { AgentIcon } from '../../components/AgentIcon'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '../../components/primitives'
import { Badge, IconButton, Modal } from '../../components/ui'
import { cn } from '../../lib/cn'
import { effortLabel } from '../../lib/models'
import { Switch } from '../settings/fields'
import {
  accessLabels, AGENTS, cadenceText, currentOnceRun, describeTime, expiredOnce, formatTime, kindLabels, needsAttention, runTime, scheduleCall, scheduleError,
  warmupText, type ScheduleProject,
} from './scheduleApi'
import { ScheduleEditor } from './ScheduleEditor'
import { HistoryDialog, openScheduleRun } from './ScheduleHistory'
import { ScheduleName } from './ScheduleName'
import { ScheduleRunStatusText } from './ScheduleRunStatus'
import { useMarkSchedulesSeen, useScheduleSeen } from './scheduleSeen'
import { useSchedules } from './scheduleStore'

type Confirmation = { task: ScheduleSummary; action: 'runNow' | 'delete' }

/** 旧目标的任务没有档位字段，按该 Agent 的默认档位显示。 */
const accessOf = (task: ScheduleSummary) => task.access ?? defaultScheduleAccess(task.agent)

/** 重置卡任务没有下次运行时间，改为显示最近一张卡的过期时间。 */
function resetCreditState(task: ScheduleSummary): string {
  if (!task.enabled) return t('已暂停')
  if (task.resetCreditExpiresAt === undefined) return t('暂未读到重置卡')
  return task.resetCreditExpiresAt === null
    ? t('暂无会过期的重置卡') : t('最近一张将于 {time} 过期', { time: describeTime(task.resetCreditExpiresAt) })
}

/** 任务名下的说明：项目、周期和与默认不同的运行设置，按 · 连成一行。 */
function taskDetails(task: ScheduleSummary, project: ScheduleProject | undefined, showProject: boolean): ReactNode[] {
  const details: ReactNode[] = []
  if (showProject) {
    details.push(project ? <span data-qn-tip={project.path}>{project.name}</span>
      : <><span className="text-qn-warn">{t('项目已移除')}</span> {task.cwd}</>)
  }
  if (task.kind !== 'resetCredit' && task.cadence) details.push(cadenceText(task.cadence))
  // 预热固定用临时对话和默认档位，重置卡任务不启动对话，都不必列对话方式与权限。
  if (task.kind && task.kind !== 'prompt') return details
  if (task.threadId) details.push(t('继续已有对话'))
  if (task.model) {
    details.push(task.effort ? t('{model} · 推理强度 {effort}', { model: task.model, effort: effortLabel(task.effort) }) : task.model)
  }
  // pi 没有权限档位，按自身配置执行。
  if (scheduleAccessModes(task.agent).length) {
    const access = accessOf(task)
    details.push(<span className={access === 'fullAccess' ? 'text-qn-warn' : undefined}>{accessLabels[access]}</span>)
  }
  return details
}

/**
 * 一个目标上的任务列表及其操作。项目面板只传当前项目的任务，集中管理页传筛选后的任务并显示所属项目。
 * 行内布局按列表自身宽度切换，窄面板里状态换到名称下方。
 * busy 按目标计算：同一目标同时只运行一项定时任务。
 */
export function ScheduleTaskList({ targetId, tasks, busy, projectOf, showProject = false, onChanged }: {
  targetId: string
  tasks: readonly ScheduleSummary[]
  busy: boolean
  projectOf: (task: ScheduleSummary) => ScheduleProject | undefined
  showProject?: boolean
  onChanged: () => void
}) {
  const list = useRef<HTMLDivElement>(null)
  const all = useSchedules((state) => state.byTarget[targetId]?.tasks)
  const handled = useScheduleSeen((state) => state.handled[targetId])
  const markHandled = useScheduleSeen((state) => state.markHandled)
  useMarkSchedulesSeen(list, targetId, tasks, all)
  const [edit, setEdit] = useState<ScheduleSummary>()
  const [history, setHistory] = useState<ScheduleSummary>()
  const [confirmation, setConfirmation] = useState<Confirmation>()
  const [saving, setSaving] = useState(false)
  const [actionError, setActionError] = useState('')
  const [now, setNow] = useState(Date.now)
  const nextRateLimitReset = Math.min(...tasks.flatMap(({ rateLimitedUntil }) =>
    rateLimitedUntil !== null && rateLimitedUntil > now ? [rateLimitedUntil] : []))

  useEffect(() => {
    // 额度重置时 daemon 可能没有任务变更，界面按已知时间更新；每分钟也刷新一次，跨天后「今天」「明天」仍然正确。
    const timer = setTimeout(() => setNow(Date.now()), Math.min(60_000, Math.max(0, nextRateLimitReset - Date.now())))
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
    <div ref={list} className="@container divide-y divide-qn-card-divider rounded-xl bg-qn-card shadow-[var(--qn-card-shadow)]">
      {tasks.map((task) => {
        const project = projectOf(task)
        const untrusted = !project?.trusted
        const { activeRun, rateLimitedUntil } = task
        const rateLimited = rateLimitedUntil !== null && rateLimitedUntil > now
        const once = task.cadence?.frequency === 'once'
        const lastRun = once ? currentOnceRun(task) : task.lastRun
        const attention = needsAttention(task, handled)
        const failed = !activeRun && lastRun?.status === 'failed'
        const warmup = warmupText((activeRun ?? task.lastRun)?.warmup)
        return (
          <article key={task.id} data-attention={attention || undefined}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 px-3 py-3 text-ui-sm text-qn-muted @2xl:grid-cols-[minmax(0,1fr)_18rem_6rem] @2xl:grid-rows-[auto_1fr] @2xl:gap-x-6 @2xl:px-4">
            <div className="flex min-w-0 items-start gap-2 text-ui @max-[15rem]:col-span-2">
              <AgentIcon agent={task.agent} size={14} className={cn('h-lh', !task.enabled && 'opacity-50')} />
              <span className="sr-only">{AGENTS[task.agent]}</span>
              <div className="min-w-0">
                <h3 className={cn('mr-2 inline wrap-anywhere font-medium', task.enabled ? 'text-qn-text' : 'text-qn-muted')}><ScheduleName targetId={targetId} task={task} /></h3>
                {task.kind && task.kind !== 'prompt' && <Badge>{kindLabels[task.kind]}</Badge>}
              </div>
            </div>
            <p className="col-span-2 min-w-0 wrap-anywhere @2xl:col-span-1 @2xl:pl-[1.375rem]">
              {taskDetails(task, project, showProject).map((detail, index) => <span key={index}>{index > 0 && ' · '}{detail}</span>)}
            </p>

            <div className="col-span-2 min-w-0 space-y-1 @2xl:col-span-1 @2xl:col-start-2 @2xl:row-span-2 @2xl:row-start-1">
              {activeRun && <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <ScheduleRunStatusText run={activeRun} />
                {activeRun.status === 'waiting' && activeRun.threadId && <button type="button"
                  className="qn-button-subtle qn-button-xs inline-flex items-center gap-1.5"
                  onClick={() => openScheduleRun(targetId, project, task, { ...activeRun, threadId: activeRun.threadId! })}>
                  <MessageSquare size={14} aria-hidden />{t('打开对话')}
                </button>}
              </div>}
              {task.waitingForIdle ? <p className="text-qn-warn">{t('等待空闲后发送')}</p> : rateLimited && !(once && !task.enabled)
                ? <p className="text-qn-warn" data-qn-tip={formatTime(rateLimitedUntil)}>
                  {t('额度预计于 {time} 恢复', { time: describeTime(rateLimitedUntil, undefined, now) })}
                </p>
                : task.requiresManualResume ? <p className="text-qn-warn">{t('确认额度恢复后，请重新启用任务。')}</p>
                  : task.kind === 'resetCredit' ? <p>{resetCreditState(task)}</p>
                    : task.enabled && task.nextRunAt !== null
                      ? <p data-qn-tip={`${formatTime(task.nextRunAt, task.cadence?.timeZone)} ${task.cadence?.timeZone ?? ''}`.trim()}>
                        {t('下次运行 {time}', { time: describeTime(task.nextRunAt, task.cadence?.timeZone, now) })}
                      </p>
                      : !activeRun && (!once || !lastRun) ? <p>{t('已暂停')}</p> : null}
              {!activeRun && lastRun && <LastRun run={lastRun} handled={failed && !attention} now={now} onOpen={() => setHistory(task)} />}
            </div>

            <div className="col-start-2 row-start-1 flex h-6 items-center justify-end gap-1 @max-[15rem]:col-span-2 @max-[15rem]:col-start-1 @max-[15rem]:row-start-4 @2xl:col-start-3">
              {task.kind !== 'resetCredit' && task.cadence?.frequency !== 'once' && <IconButton size="sm" label={t('立即运行')}
                disabled={saving || untrusted || busy || rateLimited || task.requiresManualResume}
                onClick={() => { setActionError(''); setConfirmation({ task, action: 'runNow' }) }}>
                <Play size={14} aria-hidden />
              </IconButton>}
              <Menu>
                <MenuTrigger asChild>
                  <IconButton size="sm" label={t('更多操作')} tooltip={false}><MoreHorizontal size={14} aria-hidden /></IconButton>
                </MenuTrigger>
                <MenuContent align="end" className="min-w-36">
                  <MenuItem icon={<History size={14} />} onSelect={() => setHistory(task)}>{t('运行记录')}</MenuItem>
                  {failed && attention && <MenuItem key={lastRun.id} icon={<Check size={14} />}
                    onSelect={() => markHandled(targetId, task, all ?? tasks)}>{t('标记为已处理')}</MenuItem>}
                  <MenuItem icon={<Pencil size={14} />} disabled={saving || untrusted || !!activeRun}
                    onSelect={() => setEdit(task)}>{t('编辑')}</MenuItem>
                  <MenuSeparator />
                  <MenuItem danger icon={<Trash2 size={14} />} disabled={saving || !!activeRun}
                    onSelect={() => { setActionError(''); setConfirmation({ task, action: 'delete' }) }}>{t('删除')}</MenuItem>
                </MenuContent>
              </Menu>
              {(once && lastRun) || expiredOnce(task, now) ? (
                <IconButton size="sm" label={t('编辑定时任务')} disabled={saving || untrusted}
                  onClick={() => setEdit(task)}><Pencil size={14} aria-hidden /></IconButton>
              ) : <span className="ml-1 inline-flex" data-qn-tip={task.enabled ? t('暂停') : t('启用')}>
                <Switch label={t('启用')} checked={task.enabled} disabled={saving || (untrusted && !task.enabled) ||
                  (task.cadence?.frequency === 'once' && !!activeRun)} onChange={(enabled) => {
                  void mutate(() => scheduleCall(targetId, 'schedule.setEnabled', { cwd: cwdOf(task), id: task.id, enabled }))
                }} />
              </span>}
            </div>
            {warmup && <p className="col-span-2 wrap-anywhere @2xl:col-span-3 @2xl:pl-[1.375rem]">{warmup}</p>}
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
    {confirmation && <Modal title={confirmation.action === 'delete' ? t('删除定时任务') : t('立即运行')} width="max-w-md"
      onClose={saving ? undefined : () => setConfirmation(undefined)}
      footer={<div className="flex justify-end gap-2">
        <button type="button" className="qn-button-subtle" disabled={saving} onClick={() => setConfirmation(undefined)}>{t('取消')}</button>
        <button type="button" disabled={saving} className={cn('qn-button', confirmation.action === 'delete' && 'qn-button-danger')} onClick={() => {
          void mutate(() => scheduleCall(targetId,
            confirmation.action === 'delete' ? 'schedule.delete' : 'schedule.runNow',
            { cwd: cwdOf(confirmation.task), id: confirmation.task.id })).then((ok) => {
            if (!ok) return
            setConfirmation(undefined)
            if (confirmation.action === 'runNow') setHistory(confirmation.task)
          })
        }}>{confirmation.action === 'delete' ? t('删除') : t('立即运行')}</button>
      </div>}>
      <p className="wrap-anywhere font-medium text-qn-text"><ScheduleName targetId={targetId} task={confirmation.task} /></p>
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

/** 上次运行的结果，点开即是运行记录。 */
function LastRun({ run, handled, now, onOpen }: { run: ScheduleRun; handled: boolean; now: number; onOpen: () => void }) {
  const at = runTime(run)
  return <button type="button" onClick={onOpen} data-qn-tip={t('运行记录')}
    className="qn-button-subtle qn-button-sm qn-button-quiet -mx-2.5 -my-1 flex max-w-[calc(100%+1.25rem)] items-start gap-1 text-left text-qn-muted">
    <ScheduleRunStatusText run={run} handled={handled} suffix={at === null ? undefined : describeTime(at, undefined, now)} />
    <span className="grid h-lh shrink-0 place-items-center"><ChevronRight size={14} aria-hidden /></span>
  </button>
}
