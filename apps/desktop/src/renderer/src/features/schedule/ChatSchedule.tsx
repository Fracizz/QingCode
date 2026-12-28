import { CalendarClock, Clock3 } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { continuationConfirmation, continuationStatus, t } from '@qn/codex-client'
import type { AgentKind, LimitContinuation, LimitContinuationChangedEvent, ScheduleAccessMode, ScheduleSkill, ScheduleSummary } from '@qn/protocol'
import { Modal } from '../../components/ui'
import { cn } from '../../lib/cn'
import { SIDE_CHAT_CONTENT_PADDING_CLASS } from '../../lib/layout'
import { prefsFor, useModels } from '../../store/models'
import { onServerEvt } from '../workspace/serverCall'
import { ScheduleEditor } from './ScheduleEditor'
import { describeTime, isProjectTask, scheduleCall, scheduleError, statuses, type ScheduleProject } from './scheduleApi'

export type ScheduleSendAction = { open: () => void }

export function ChatSchedule({ targetId, agent, threadId, project, title, draft, skills, access, compact, contentWidthClassName, onActionChange }: {
  targetId: string
  agent: AgentKind
  threadId: string
  project?: ScheduleProject
  title?: string
  draft?: string
  skills?: ScheduleSkill[]
  access?: ScheduleAccessMode
  compact?: boolean
  contentWidthClassName: string
  onActionChange: (action: ScheduleSendAction | undefined) => void
}) {
  const cwd = project?.trusted ? project.path : undefined
  const [once, setOnce] = useState(false)
  // undefined 表示还在查，null 表示没有安排。已有待发消息时不能先闪出新建入口。
  const [task, setTask] = useState<ScheduleSummary | null>()
  const [record, setRecord] = useState<LimitContinuation | null>(null)
  const [confirmation, setConfirmation] = useState<LimitContinuation>()
  const [edit, setEdit] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now)
  const refreshContinuation = useRef<() => void>(() => undefined)
  const modelPrefs = useModels((state) => prefsFor(state, targetId, agent, threadId))

  useEffect(() => {
    let disposed = false
    void scheduleCall(targetId, 'schedule.capabilities', {}).then((capabilities) => {
      if (!disposed) setOnce(capabilities?.once === true)
    }, () => undefined)
    return () => { disposed = true }
  }, [targetId])

  useEffect(() => {
    if (!once || !cwd) return
    let revision = 0
    let disposed = false
    const load = () => {
      const request = ++revision
      void scheduleCall(targetId, 'schedule.list', { cwd }).then((tasks) => {
        if (!disposed && request === revision) {
          setTask(tasks.find((item) => item.chatSend && item.agent === agent && item.threadId === threadId &&
            isProjectTask(item, { path: cwd })) ?? null)
        }
      }, () => undefined)
    }
    const off = onServerEvt('schedule.changed', (target) => { if (target === targetId) load() })
    load()
    return () => { disposed = true; off() }
  }, [once, targetId, agent, threadId, cwd])

  useEffect(() => {
    if (agent === 'pi') return
    let revision = 0
    let disposed = false
    const load = () => {
      const request = ++revision
      void scheduleCall(targetId, 'schedule.continuation.get', { agent, threadId }).then((value) => {
        if (!disposed && request === revision) setRecord(value)
      }, () => undefined)
    }
    const off = onServerEvt<LimitContinuationChangedEvent>('schedule.continuation.changed', (target, event) => {
      if (target === targetId && event.agent === agent && event.threadId === threadId) load()
    })
    refreshContinuation.current = load
    load()
    return () => { disposed = true; off(); refreshContinuation.current = () => undefined }
  }, [agent, targetId, threadId])

  useEffect(() => {
    if (record?.status !== 'scheduled') return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [record?.status])

  async function changeContinuation(activate: LimitContinuation | null): Promise<void> {
    if (agent === 'pi') return
    setPending(true)
    setError('')
    try {
      if (activate && cwd && activate.resetsAt !== null) {
        await scheduleCall(targetId, 'schedule.continuation.enable', {
          agent, threadId, cwd, turnId: activate.turnId, resetsAt: activate.resetsAt,
        })
        setConfirmation(undefined)
      } else if (record) {
        await scheduleCall(targetId, 'schedule.continuation.cancel', { agent, threadId, turnId: record.turnId })
      }
    } catch (err) {
      setError(scheduleError(err))
    } finally {
      setPending(false)
      refreshContinuation.current()
    }
  }

  const scheduled = !!task && (task.enabled || !!task.activeRun)
  const showSchedule = once && project?.trusted && scheduled
  const canCreate = once && project?.trusted && task !== undefined && !scheduled && !!draft?.trim()
  // 新建只在发送菜单里提供。切换会话或撤销信任时，同步移除旧会话的操作。
  useLayoutEffect(() => {
    if (!canCreate) return
    onActionChange({ open: () => { setError(''); setEdit(true) } })
    return () => onActionChange(undefined)
  }, [canCreate, onActionChange])
  const taskStatus = task?.waitingForIdle ? t('等待空闲后发送')
    : task?.activeRun ? statuses[task.activeRun.status]
      : task?.nextRunAt != null ? describeTime(task.nextRunAt, task.cadence?.timeZone)
        : undefined
  if (!showSchedule && !record && !confirmation && !error && !edit && !cancelling) return null
  // 边距和宽度与输入框一致，宽窗口里不会贴到主区左侧。
  return <div className={compact ? SIDE_CHAT_CONTENT_PADDING_CLASS : 'px-6'}><div className={cn('mx-auto flex flex-wrap items-center gap-x-2 gap-y-1 py-0.5 text-ui-sm text-qn-muted empty:hidden', contentWidthClassName)}>
    {record && <div className="flex flex-wrap items-center gap-2">
      <Clock3 size={14} aria-hidden />
      <span>{continuationStatus(record, now)}</span>
      {record.status === 'available' && record.sendAt !== null && cwd && <button type="button" className="qn-button-subtle qn-button-xs"
        onClick={() => { setError(''); setConfirmation(record) }}>{t('重置后继续')}</button>}
      {record.status === 'scheduled' && <button type="button" className="qn-button-subtle qn-button-xs" disabled={pending}
        onClick={() => void changeContinuation(null)}>{t('取消')}</button>}
    </div>}
    {showSchedule && <>
      <button type="button" className="qn-button-subtle qn-button-xs inline-flex items-center gap-1.5" disabled={!!task?.activeRun}
        onClick={() => { setError(''); setEdit(true) }}>
        <CalendarClock size={14} aria-hidden />{t('查看定时发送')}
      </button>
      {taskStatus && <span>{taskStatus}</span>}
      {task?.enabled && !task.activeRun && <button type="button" className="qn-button-subtle qn-button-xs"
        onClick={() => { setError(''); setCancelling(true) }}>{t('取消定时发送')}</button>}
    </>}
    {error && !confirmation && !cancelling && <p role="alert" className="text-qn-danger">{error}</p>}
    {confirmation?.sendAt != null && <Modal title={t('重置后继续')} width="max-w-sm"
      onClose={pending ? undefined : () => setConfirmation(undefined)}
      footer={<div className="flex justify-end gap-2">
        <button type="button" className="qn-button-subtle" disabled={pending} onClick={() => setConfirmation(undefined)}>{t('取消')}</button>
        <button type="button" className="qn-button" disabled={pending || record?.turnId !== confirmation.turnId || record.status !== 'available'}
          onClick={() => void changeContinuation(confirmation)}>{t('开启本次继续')}</button>
      </div>}>
      <p>{continuationConfirmation(confirmation.sendAt)}</p>
      <p className="mt-2 text-qn-muted">{t('对话空闲后最多发送一次，可以提前取消。')}</p>
      {error && <p role="alert" className="mt-2 text-qn-danger">{error}</p>}
    </Modal>}
    {edit && project?.trusted && <ScheduleEditor projects={[project]} initialProject={project} task={scheduled ? task : undefined}
      chatSend={{ agent, threadId, title, prompt: draft, skills, access, ...modelPrefs }}
      onClose={() => setEdit(false)} onSave={async (_, input) => {
        const saved = await scheduleCall(targetId, 'schedule.upsert', input)
        setTask(saved)
        setEdit(false)
      }} />}
    {cancelling && task && cwd && <Modal title={t('取消定时发送')} width="max-w-sm"
      onClose={pending ? undefined : () => setCancelling(false)}
      footer={<div className="flex justify-end gap-2">
        <button type="button" className="qn-button-subtle" disabled={pending} onClick={() => setCancelling(false)}>{t('返回')}</button>
        <button type="button" className="qn-button" disabled={pending} onClick={() => {
          setPending(true)
          setError('')
          void scheduleCall(targetId, 'schedule.setEnabled', { id: task.id, cwd, enabled: false })
            .then((updated) => { setTask(updated); setCancelling(false) }, (err) => setError(scheduleError(err)))
            .finally(() => setPending(false))
        }}>{t('取消定时发送')}</button>
      </div>}>
      <p className="whitespace-pre-wrap wrap-anywhere">{task.prompt}</p>
      {error && <p role="alert" className="mt-2 text-qn-danger">{error}</p>}
    </Modal>}
  </div></div>
}
