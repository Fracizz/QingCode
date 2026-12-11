import { useEffect, useState } from 'react'
import { Check, Copy, FileDiff, SquareArrowOutUpRight } from 'lucide-react'
import { t } from '@qn/codex-client'
import { isTerminalDelegationStatus } from '@qn/protocol'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { AgentIcon } from '../../components/AgentIcon'
import { ReplyMarkdown } from '../../components/MessageMarkdown'
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from '../../components/primitives'
import { targetDisplayName } from '../../components/targetName'
import { IconButton, Modal } from '../../components/ui'
import { agentLabel } from '../../lib/agents'
import { cn } from '../../lib/cn'
import { copyText } from '../../lib/clipboard'
import { useTargets } from '../../store/targets'
import { DelegationStatusIcon } from './DelegationStatusIcon'
import { clip, reviewEntry, statusLabel, taskDetailRows, taskTitle, type TaskDetailRow } from './delegationModel'
import { openWorkerThread, useDelegation } from './delegationStore'
import { useTaskClock } from './useTaskClock'

const DETAIL_TONE = { warn: 'text-qn-warn', danger: 'text-qn-danger', ok: 'text-qn-ok' }

export function TaskDetailDialog({ task, onClose }: { task: DelegatedTask; onClose: () => void }) {
  const [returnFocus] = useState(() => document.activeElement instanceof HTMLElement ? document.activeElement : null)
  const target = useTargets((state) => state.targets.find((item) => item.id === task.workerTargetId))
  const openReview = useDelegation((state) => state.openReview)
  const groupSize = useDelegation((state) => task.groupId
    ? Object.values(state.tasks).filter((item) => item.groupId === task.groupId).length : 0)
  const done = isTerminalDelegationStatus(task.status)
  const waiting = task.status === 'waiting'
  const failed = task.status === 'failed'
  const now = useTaskClock(!done)
  const entry = reviewEntry(task)
  const { progress, fields, stats } = taskDetailRows(task, now, groupSize)

  return (
    <Modal title={clip(taskTitle(task.prompt, task.title), 160)} width="max-w-2xl" className="wrap-anywhere"
      bodyClassName="flex flex-col overflow-hidden" onClose={onClose}
      onCloseAutoFocus={(event) => {
        event.preventDefault()
        if (!useDelegation.getState().reviewId) returnFocus?.focus({ preventScroll: true })
      }} footer={
      (entry || task.threadId) && (
        <div className="flex flex-wrap justify-end gap-2">
          {task.threadId && (
            <button type="button" className={cn('inline-flex items-center gap-1.5', entry ? 'qn-button-subtle' : 'qn-button')}
              onClick={() => { onClose(); openWorkerThread(task) }}>
              <SquareArrowOutUpRight size={14} aria-hidden />{waiting ? t('处理待办') : t('打开执行方对话')}
            </button>
          )}
          {entry && (
            <button type="button" className="qn-button inline-flex items-center gap-1.5" onClick={() => openReview(task.id)}>
              <FileDiff size={14} aria-hidden />{entry === 'review' ? t('审阅改动') : t('清理工作区')}
            </button>
          )}
        </div>
      )
    }>
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 pb-3 text-ui-sm tabular-nums text-qn-muted">
        <span className="flex min-w-0 items-center gap-1.5">
          <AgentIcon agent={task.agent} size={14} />
          <span className="truncate font-medium text-qn-text">{target ? targetDisplayName(target) : task.workerTargetId}</span>
          <span>{agentLabel(task.agent)}</span>
        </span>
        <span className={cn('inline-flex items-center gap-1', waiting && 'text-qn-warn', failed && 'text-qn-danger', task.status === 'completed' && 'text-qn-ok')}>
          <DelegationStatusIcon status={task.status} decorative />{statusLabel(task.status)}
        </span>
        {stats.map(({ key, label, value, tone }) => (
          <span key={key} className={tone && DETAIL_TONE[tone]} data-qn-tip={label}>{value}</span>
        ))}
      </div>

      <TabsRoot defaultValue="overview" className="flex min-h-0 flex-1 flex-col">
        <TabsList aria-label={t('任务详情')} className="mb-3 shrink-0 border-b border-qn-border pb-2">
          <TabsTrigger value="overview">{t('总览')}</TabsTrigger>
          <TabsTrigger value="brief">{t('任务说明')}</TabsTrigger>
        </TabsList>
        <TabsContent value="overview" className="qn-scroll min-h-0 flex-1 space-y-3 overflow-y-auto rounded-md focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-qn-outline-hover">
          {progress.map((row) => <TaskText key={row.key} row={row} />)}
          <dl className="grid grid-cols-[minmax(4.5rem,auto)_minmax(0,1fr)] divide-y divide-qn-border rounded-lg bg-qn-segment-track/55 px-3 py-1 text-ui-sm">
            {fields.map((row) => <TaskField key={row.key} row={row} />)}
          </dl>
        </TabsContent>
        <TabsContent value="brief" className="qn-scroll min-h-0 flex-1 overflow-y-auto rounded-md focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-qn-outline-hover">
          <TaskText row={{ key: 'brief', label: t('任务说明'), value: task.prompt, copyLabel: t('复制任务说明') }} />
        </TabsContent>
      </TabsRoot>
    </Modal>
  )
}

function TaskText({ row: { key, label, value, copyLabel, tone } }: { row: TaskDetailRow }) {
  return (
    <section className={cn('rounded-lg px-3 py-2.5', tone === 'warn' ? 'bg-qn-warn/10' : tone === 'danger' ? 'bg-qn-danger/10' : 'bg-qn-segment-track/55')}>
      <div className="mb-1 flex min-h-6 items-center justify-between gap-2">
        <h2 className={cn('font-medium', tone ? DETAIL_TONE[tone] : 'text-qn-text')}>{label}</h2>
        {copyLabel && <CopyDetail value={value} label={copyLabel} />}
      </div>
      {key === 'result' ? (
        <div className="qn-markdown min-w-0 select-text wrap-anywhere text-ui-sm text-qn-prose">
          <ReplyMarkdown text={value} streaming={false} />
        </div>
      ) : <p className="whitespace-pre-wrap wrap-anywhere select-text text-ui-sm leading-relaxed text-qn-text">{value}</p>}
    </section>
  )
}

function TaskField({ row: { label, value, copyLabel, tone } }: { row: TaskDetailRow }) {
  return (
    <div className="col-span-2 grid grid-cols-subgrid items-start py-1.5">
      <dt className="max-w-36 pr-3 pt-1 text-qn-muted">{label}</dt>
      <dd className="flex min-w-0 items-start justify-between gap-1.5">
        <span className={cn('min-w-0 wrap-anywhere py-1 select-text text-ui-xs', copyLabel && 'font-mono', tone ? DETAIL_TONE[tone] : 'text-qn-text')}>{value}</span>
        {copyLabel && <CopyDetail value={value} label={copyLabel} />}
      </dd>
    </div>
  )
}

function CopyDetail({ value, label }: { value: string; label: string }) {
  const [feedback, setFeedback] = useState<{ ok: boolean } | null>(null)
  useEffect(() => {
    if (!feedback) return
    const timer = setTimeout(() => setFeedback(null), 2000)
    return () => clearTimeout(timer)
  }, [feedback])
  const message = feedback && (feedback.ok ? t('已复制') : t('复制失败'))
  return (
    <>
      <IconButton size="sm" label={label} tooltip={!message} onClick={async (event) => {
        setFeedback({ ok: await copyText(value, event.currentTarget) })
      }}>
        {feedback?.ok ? <Check size={14} className="text-qn-ok" /> : <Copy size={14} className={feedback && !feedback.ok ? 'text-qn-danger' : undefined} />}
      </IconButton>
      <span role="status" className="sr-only">{message}</span>
    </>
  )
}
