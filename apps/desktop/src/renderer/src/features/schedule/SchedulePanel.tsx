import { CalendarClock, Plus, RotateCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { t } from '@qn/codex-client'
import type {
  AgentKind, ScheduleCadence, ScheduleInput, ScheduleMethods, ScheduleRun,
  ScheduleRunReason, ScheduleRunStatus, ScheduleSummary,
} from '@qn/protocol'
import type { Project } from '../../../../shared/backendApi'
import { Select } from '../../components/primitives'
import { Checkbox, IconButton, Modal } from '../../components/ui'
import { BackendCallError, call } from '../../lib/backend'
import { applyThreadPrefs } from '../../lib/threadPrefs'
import { threadListFor, useCodex } from '../../store/codex'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { useThreadPrefs } from '../../store/threadPrefs'
import { isSamePath, toWorkspaceRoot } from '../explorer/treeModel'
import { useSettings } from '../settings/settingsStore'
import { onServerEvt } from '../workspace/serverCall'
import { ScheduleTimeField, scheduleTimeFormat } from './ScheduleTimeField'

const AGENTS = { codex: 'Codex', claude: 'Claude', pi: 'pi' } satisfies Record<AgentKind, string>
const statuses: Record<ScheduleRunStatus, string> = {
  running: t('运行中'), waiting: t('等待你处理'), succeeded: t('运行成功'), failed: t('运行失败'),
  interrupted: t('已中断'), skipped: t('已跳过'), missed: t('错过触发时间'), rateLimited: t('Agent 额度已耗尽'),
}
const reasons: Record<ScheduleRunReason, string> = {
  agentUnavailable: t('Agent 无法启动'), profileChanged: t('Agent 配置已变化，请重新保存任务'),
  projectUnavailable: t('项目目录不可用，任务已暂停'), startFailed: t('无法启动定时对话'),
  permissionsUnavailable: t('Codex 未确认只读权限，提示词未发送'),
  timeout: t('运行超时'), agentExited: t('Agent 已退出'), daemonRestarted: t('目标服务已重启'),
  turnFailed: t('对话运行出错'), busy: t('目标上有另一项定时任务在运行'),
  threadBusy: t('所选对话正在运行'), threadUnavailable: t('所选对话不可用'),
}

function scheduleCall<M extends keyof ScheduleMethods>(
  targetId: string, method: M, params: ScheduleMethods[M]['params'],
): Promise<ScheduleMethods[M]['result']> {
  return call('server.req', { targetId, method, params }) as Promise<ScheduleMethods[M]['result']>
}

function scheduleError(error: unknown): string {
  if (error instanceof BackendCallError && error.code === 'method') return t('目标服务版本过旧，请升级后使用定时任务。')
  return error instanceof Error ? t(error.message) : t('定时任务请求失败')
}

function formatTime(at: number, timeZone?: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short', timeZone }).format(at)
}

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

type Confirmation = { task: ScheduleSummary; action: 'runNow' | 'delete' }

type ScheduleProject = Project & { targetName: string }

function projectOption(project: ScheduleProject) {
  return {
    value: project.id,
    label: <span className="block truncate">{project.name} · {project.targetName}</span>,
    description: project.path,
  }
}

export function SchedulePanel({ targetId, cwd }: { targetId?: string; cwd?: string }) {
  const targets = useTargets((state) => state.targets)
  const states = useTargets((state) => state.states)
  const projectLists = useProjects((state) => state.byTarget)
  const workspaceProjectId = useProjects((state) => state.targetId === targetId ? state.selectedId : null)
  const loadProjects = useProjects((state) => state.load)
  const [selectedId, setSelectedId] = useState('')
  const [creating, setCreating] = useState(false)

  useEffect(() => {
    for (const target of targets) {
      if (states[target.id]?.state === 'ready' && !useProjects.getState().byTarget[target.id]) void loadProjects(target.id)
    }
  }, [loadProjects, states, targets])

  const projects = targets.flatMap((target) => states[target.id]?.state === 'ready'
    ? (projectLists[target.id]?.projects ?? []).filter((project) => !project.hidden)
      .map((project) => ({ ...project, targetName: target.name })) : [])
  const current = projects.find((project) => project.targetId === targetId && project.id === workspaceProjectId) ??
    projects.find((project) => cwd && project.targetId === targetId && isSamePath(cwd, toWorkspaceRoot(project.path)))
  const selected = projects.find((project) => project.id === selectedId) ?? current
  const trustedProjects = projects.filter(({ trusted }) => trusted)

  return <section className="flex min-h-0 flex-1 flex-col" aria-label={t('定时任务')}>
    <div className="flex items-center gap-2 px-3 pt-3">
      <Select aria-label={t('项目')} value={selected?.id ?? ''} onValueChange={setSelectedId}
        options={projects.map(projectOption)} placeholder={t('选择项目')} disabled={!projects.length}
        className="min-w-0 flex-1" />
      <button type="button" className="qn-button inline-flex shrink-0 items-center gap-1.5"
        disabled={!trustedProjects.length} onClick={() => setCreating(true)}>
        <Plus size={14} />{t('新建任务')}
      </button>
    </div>
    {selected
      ? <ProjectSchedules key={selected.id} project={selected} />
      : <p className="px-3 py-4 text-ui text-qn-muted">{t('选择项目后查看定时任务。')}</p>}
    {!trustedProjects.length && <p className="px-3 py-2 text-ui text-qn-muted">{t('新建定时任务需要已连接且受信任的项目。')}</p>}
    {creating && <ScheduleEditor projects={trustedProjects} initialProject={selected} onClose={() => setCreating(false)}
      onSave={async (project, input) => {
        await scheduleCall(project.targetId, 'schedule.upsert', input)
        setSelectedId(project.id)
        setCreating(false)
      }} />}
  </section>
}

function ProjectSchedules({ project }: { project: ScheduleProject }) {
  const { targetId, path: cwd } = project
  const load = useCallback(() => scheduleCall(targetId, 'schedule.list', { cwd }), [targetId, cwd])
  const { data, error, refresh } = useScheduleData(targetId, load)
  const [edit, setEdit] = useState<ScheduleSummary>()
  const [history, setHistory] = useState<ScheduleSummary>()
  const [confirmation, setConfirmation] = useState<Confirmation>()
  const [saving, setSaving] = useState(false)
  const [actionError, setActionError] = useState('')
  const [now, setNow] = useState(Date.now)
  const untrusted = !project.trusted
  const panelBusy = data?.some((task) => task.activeRun)
  const nextRateLimitReset = Math.min(...(data ?? []).flatMap(({ rateLimitedUntil }) =>
    rateLimitedUntil !== null && rateLimitedUntil > now ? [rateLimitedUntil] : []))

  useEffect(() => {
    if (!Number.isFinite(nextRateLimitReset)) return
    // 额度重置时 daemon 可能没有任务变更，界面按已知时间更新。
    const delay = Math.min(2_147_483_647, Math.max(0, nextRateLimitReset - Date.now()))
    const timer = setTimeout(() => setNow(Date.now()), delay)
    return () => clearTimeout(timer)
  }, [nextRateLimitReset, now])

  async function mutate(action: () => Promise<unknown>): Promise<boolean> {
    setSaving(true)
    setActionError('')
    try {
      await action()
      refresh()
      return true
    } catch (err) {
      setActionError(scheduleError(err))
      return false
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex justify-end px-3 py-1">
        <IconButton size="sm" label={t('刷新')} onClick={refresh}><RotateCw size={14} /></IconButton>
      </div>
      <div className="qn-scroll min-h-0 flex-1 overflow-auto px-3 py-2 text-ui">
        {error && <p role="alert" className="py-2 text-qn-danger">{error}</p>}
        {actionError && !confirmation && <p role="alert" className="py-2 text-qn-danger">{actionError}</p>}
        {untrusted && <p className="py-2 text-qn-warn">{t('仅受信任的项目可以保存或运行定时任务')}</p>}
        {!data && !error && <p className="py-2 text-qn-muted">{t('正在加载定时任务…')}</p>}
        {data?.length === 0 && <p className="py-3 text-qn-muted">{t('当前项目没有定时任务')}</p>}
        {data?.map((task) => {
          const currentRun = task.activeRun ?? task.lastRun
          const { rateLimitedUntil } = task
          const rateLimited = rateLimitedUntil !== null && rateLimitedUntil > now
          return (
            <article key={task.id} className="mb-3 space-y-2 rounded-xl bg-qn-card p-3 shadow-[var(--qn-card-shadow)] last:mb-0">
              <div className="flex flex-wrap items-start justify-between gap-1">
                <h3 className="min-w-0 wrap-anywhere font-medium text-qn-text">{task.name}</h3>
                <span className="text-ui-sm text-qn-muted">
                  {AGENTS[task.agent]} · {task.threadId ? t('继续已有对话') : t('每次新建对话')}
                </span>
              </div>
              <p className="text-ui-sm text-qn-muted">
                {task.enabled && task.nextRunAt !== null
                  ? t('下次运行 {time}', { time: formatTime(task.nextRunAt, task.cadence.timeZone) }) : t('已暂停')}
                {task.enabled && task.nextRunAt !== null && <span className="block wrap-anywhere">{task.cadence.timeZone}</span>}
              </p>
              {currentRun && <p className="text-ui-sm text-qn-muted">
                {statuses[currentRun.status]}{currentRun.reason && <> · {reasons[currentRun.reason]}</>}
              </p>}
              {rateLimited && <p className="text-ui-sm text-qn-warn">
                {t('额度预计于 {time} 恢复', { time: formatTime(rateLimitedUntil, task.cadence.timeZone) })}
              </p>}
              {task.requiresManualResume && <p className="text-ui-sm text-qn-warn">{t('确认额度恢复后，请重新启用任务。')}</p>}
              <div className="flex flex-wrap gap-1">
                <button type="button" className="qn-button-subtle" onClick={() => setHistory(task)}>{t('运行记录')}</button>
                <button type="button" className="qn-button-subtle" disabled={saving || (untrusted && !task.enabled)} onClick={() => {
                  void mutate(() => scheduleCall(targetId, 'schedule.setEnabled', { cwd, id: task.id, enabled: !task.enabled }))
                }}>{task.enabled ? t('暂停') : t('启用')}</button>
                <button type="button" className="qn-button-subtle"
                  disabled={saving || untrusted || panelBusy || rateLimited || task.requiresManualResume}
                  onClick={() => { setActionError(''); setConfirmation({ task, action: 'runNow' }) }}>
                  {t('立即运行')}
                </button>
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
      {edit && <ScheduleEditor task={edit} initialProject={project} projects={untrusted ? [] : [project]}
        onClose={() => setEdit(undefined)} onSave={async (_, input) => {
          await scheduleCall(targetId, 'schedule.upsert', input)
          refresh()
          setEdit(undefined)
        }} />}
      {history && <HistoryDialog project={project} task={history} close={() => setHistory(undefined)} />}
      {confirmation && <Modal title={confirmation.action === 'delete' ? t('删除定时任务') : t('立即运行')}
        onClose={saving ? undefined : () => setConfirmation(undefined)}
        footer={<div className="flex justify-end gap-2">
          <button type="button" className="qn-button-subtle" disabled={saving} onClick={() => setConfirmation(undefined)}>{t('取消')}</button>
          <button type="button" className="qn-button" disabled={saving} onClick={() => {
            void mutate(() => scheduleCall(targetId,
              confirmation.action === 'delete' ? 'schedule.delete' : 'schedule.runNow',
              { cwd, id: confirmation.task.id })).then((ok) => {
              if (!ok) return
              setConfirmation(undefined)
              if (confirmation.action === 'runNow') setHistory(confirmation.task)
            })
          }}>{confirmation.action === 'delete' ? t('删除') : t('立即运行')}</button>
        </div>}>
        <p className="text-qn-text">{confirmation.task.name}</p>
        <p className="mt-2 text-qn-muted">{confirmation.action === 'delete'
          ? t('删除会移除任务及运行记录，已有 Agent 对话仍可在项目中查看。')
          : confirmation.task.threadId
            ? t('本次会向所选对话发送提示词，并消耗你的 Agent 额度。')
            : t('本次会创建一个新对话，并消耗你的 Agent 额度。')}</p>
        {confirmation.action === 'runNow' && confirmation.task.agent === 'pi' && <p className="mt-2 text-qn-warn">{t('pi 没有逐次审批，工具按 pi 自身配置执行。')}</p>}
        {actionError && <p role="alert" className="mt-2 text-qn-danger">{actionError}</p>}
      </Modal>}
    </div>
  )
}

function ScheduleEditor({ task, projects, initialProject, onClose, onSave }: {
  task?: ScheduleSummary
  projects: readonly ScheduleProject[]
  initialProject?: ScheduleProject
  onClose: () => void
  onSave: (project: ScheduleProject, input: ScheduleInput) => Promise<void>
}) {
  const [name, setName] = useState(task?.name ?? '')
  const [prompt, setPrompt] = useState(task?.prompt ?? '')
  const [projectId, setProjectId] = useState(initialProject?.trusted ? initialProject.id : '')
  const project = projects.find(({ id }) => id === projectId)
  const targetId = project?.targetId ?? ''
  const cwd = project?.path ?? ''
  const settings = useSettings((state) => state.settings.agents[targetId])
  const agents = (Object.keys(AGENTS) as AgentKind[]).map((value) => ({
    value, label: AGENTS[value], disabled: settings?.[value]?.enabled === false,
  }))
  const [agent, setAgent] = useState<AgentKind>(task?.agent ?? agents.find((item) => !item.disabled)?.value ?? 'codex')
  const [conversationMode, setConversationMode] = useState<'new' | 'continue'>(task?.threadId ? 'continue' : 'new')
  const [threadId, setThreadId] = useState(task?.threadId ?? '')
  const threadList = useCodex((state) => threadListFor(state, targetId, cwd))
  const refreshThreads = useCodex((state) => state.refreshThreads)
  const threadPrefs = useThreadPrefs((state) => state.byTarget[targetId])
  const continuing = conversationMode === 'continue'
  const threads = continuing ? applyThreadPrefs(threadList?.threads ?? [], threadPrefs, project?.id)
    .filter((thread) => thread.agent === agent && isSamePath(toWorkspaceRoot(cwd), toWorkspaceRoot(thread.cwd))) : []
  const selectedThread = threads.find((thread) => thread.id === threadId)
  const [enabled, setEnabled] = useState(task?.enabled ?? false)
  const [piAcknowledged, setPiAcknowledged] = useState(false)
  const [cadence, setCadence] = useState<ScheduleCadence>(task?.cadence ?? {
    frequency: 'weekdays', time: '09:00', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, weekday: 1,
  })
  const [preview, setPreview] = useState<number[]>([])
  const [previewError, setPreviewError] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const validTime = scheduleTimeFormat.test(cadence.time)
  const previewReady = !!targetId && validTime && !!cadence.timeZone

  function saveBlocker(): string {
    if (!project) return t('新建定时任务需要已连接且受信任的项目。')
    if (!name.trim()) return t('请填写任务名称。')
    if (settings?.[agent]?.enabled === false) return t('请选择已启用的 Agent。')
    if (agent === 'pi' && !piAcknowledged) return t('请确认 pi 的工具执行权限')
    if (continuing && !selectedThread) return t('请选择此 Agent 的已有对话')
    if (!prompt.trim()) return t('请填写每次运行时要发送的提示词。')
    if (!cadence.time) return t('请填写运行时间。')
    if (!validTime) return t('请以 HH:MM 格式填写运行时间。')
    if (!cadence.timeZone) return t('请填写时区。')
    return previewError
  }
  const blocker = saveBlocker()
  const feedback = saving ? t('保存中…') : blocker || error
  const feedbackFailed = !saving && !!feedback && feedback === (blocker ? previewError : error)

  useEffect(() => {
    if (continuing && targetId && cwd && !threadListFor(useCodex.getState(), targetId, cwd)?.loading) {
      void refreshThreads({ targetId, cwd })
    }
  }, [continuing, refreshThreads, targetId, cwd])

  useEffect(() => {
    if (!previewReady) {
      setPreview([])
      setPreviewError('')
      return
    }
    let disposed = false
    const timer = setTimeout(() => {
      void scheduleCall(targetId, 'schedule.preview', { cadence }).then((dates) => {
        if (!disposed) {
          setPreview(dates)
          setPreviewError('')
        }
      }, (err: unknown) => {
        if (!disposed) {
          setPreview([])
          setPreviewError(scheduleError(err))
        }
      })
    }, 180)
    return () => { disposed = true; clearTimeout(timer) }
  }, [cadence, previewReady, targetId])

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (saving || blocker || !project) return
    setSaving(true)
    setError('')
    try {
      await onSave(project, { id: task?.id, cwd, name, prompt, agent, threadId: continuing ? threadId : null, cadence, enabled, piAcknowledged })
    } catch (err) {
      setError(scheduleError(err))
      setSaving(false)
    }
  }

  const weekdays = Array.from({ length: 7 }, (_, day) => ({
    value: String(day),
    label: new Intl.DateTimeFormat(undefined, { weekday: 'long', timeZone: 'UTC' }).format(Date.UTC(2026, 0, 4 + day)),
  }))
  const mode = agent === 'codex' ? t('Codex 使用只读沙箱。')
    : agent === 'claude' ? t('Claude 使用计划模式。') : t('pi 没有逐次审批，工具按 pi 自身配置执行。')

  return <Modal title={task ? t('编辑定时任务') : t('新建定时任务')} onClose={saving ? undefined : onClose}
    description={t('每次运行都会消耗你的 Agent 额度。')}
    footer={<div className="flex items-center gap-3">
      <p id="qn-schedule-feedback" role="status"
        className={`min-w-0 flex-1 wrap-anywhere text-ui-sm ${feedbackFailed ? 'text-qn-danger' : 'text-qn-muted'}`}>
        {feedback}
      </p>
      <div className="flex shrink-0 gap-2">
        <button type="button" className="qn-button-subtle" disabled={saving} onClick={onClose}>{t('取消')}</button>
        <button type="submit" form="qn-schedule-form" className="qn-button" disabled={saving || !!blocker}
          aria-describedby={feedback ? 'qn-schedule-feedback' : undefined}>{t('保存')}</button>
      </div>
    </div>}>
    <form id="qn-schedule-form" className="space-y-3" onSubmit={(event) => { void submit(event) }}>
      <div className="space-y-1">
        <span>{t('项目')}</span>
        <Select aria-label={t('项目')} value={project?.id ?? ''} className="w-full"
          options={projects.map(projectOption)} placeholder={t('选择已信任的项目')} disabled={!!task || saving}
          onValueChange={(value) => { setProjectId(value); setThreadId(''); setPiAcknowledged(false); setPreview([]); setPreviewError('') }} />
        {!project && <p className="text-qn-muted">{t('新建定时任务需要已连接且受信任的项目。')}</p>}
      </div>
      <label className="block space-y-1">
        <span>{t('任务名称')} <span aria-hidden="true">*</span></span>
        <input className="qn-input w-full" value={name} maxLength={120} required onChange={(event) => setName(event.target.value)} />
      </label>
      <div className="space-y-1">
        <span>Agent</span>
        <Select value={agent} aria-label="Agent" className="w-full"
          onValueChange={(value) => { setAgent(value as AgentKind); setThreadId(''); setPiAcknowledged(false) }}
          options={agents} />
        <p className={agent === 'pi' ? 'text-qn-warn' : 'text-qn-muted'}>{mode}</p>
        {settings?.[agent]?.enabled === false && <p className="text-qn-warn">{t('目标中的 Agent 已停用')}</p>}
      </div>
      {agent === 'pi' && <Checkbox checked={piAcknowledged} onChange={setPiAcknowledged}>
        {t('我确认允许 pi 在此项目中按自身配置执行工具')}
      </Checkbox>}
      <div className="space-y-1">
        <span>{t('对话方式')}</span>
        <Select aria-label={t('对话方式')} value={conversationMode} className="w-full"
          options={[{ value: 'new', label: t('每次新建对话') }, { value: 'continue', label: t('继续已有对话') }]}
          onValueChange={(value) => setConversationMode(value === 'continue' ? 'continue' : 'new')} />
      </div>
      {continuing && project && <div className="space-y-1">
        <span>{t('选择对话')}</span>
        <Select aria-label={t('选择对话')} value={selectedThread?.id ?? ''} onValueChange={setThreadId}
          className="w-full" placeholder={t('选择当前项目的对话')} disabled={!threads.length}
          options={threads.map((thread) => ({
            value: thread.id, label: <span className="block truncate">{thread.title}</span>,
            description: thread.updatedAt > 0 ? formatTime(thread.updatedAt) : undefined,
          }))} />
        {threadList?.loading && <p className="text-qn-muted">{t('正在加载对话…')}</p>}
        {threadList?.error && <p role="alert" className="text-qn-danger">{threadList.error}</p>}
        {threadList && !threadList.loading && !threadList.error && (threadId && !selectedThread
          ? <p className="text-qn-warn">{t('所选对话已不可用，请重新选择。')}</p>
          : !threads.length && <p className="text-qn-muted">{t('当前项目没有此 Agent 的已有对话。')}</p>)}
      </div>}
      <label className="block space-y-1">
        <span>{t('提示词')} <span aria-hidden="true">*</span></span>
        <textarea className="qn-input min-h-24 w-full resize-y" value={prompt} maxLength={16_000} required
          placeholder={t('输入每次运行时要发送给 Agent 的消息')}
          onChange={(event) => setPrompt(event.target.value)} />
      </label>
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <span>{t('频率')}</span>
          <Select aria-label={t('频率')} value={cadence.frequency} className="w-full"
            options={[
              { value: 'daily', label: t('每天') }, { value: 'weekdays', label: t('工作日') }, { value: 'weekly', label: t('每周') },
            ]}
            onValueChange={(value) => setCadence({ ...cadence, frequency: value as ScheduleCadence['frequency'], weekday: cadence.weekday ?? 1 })} />
        </div>
        <ScheduleTimeField value={cadence.time} onChange={(time) => setCadence({ ...cadence, time })} />
      </div>
      {cadence.frequency === 'weekly' && <Select aria-label={t('星期')} value={String(cadence.weekday ?? 1)} className="w-full"
        options={weekdays} onValueChange={(day) => setCadence({ ...cadence, weekday: Number(day) })} />}
      <label className="block space-y-1">
        <span>{t('时区')} <span aria-hidden="true">*</span></span>
        <input className="qn-input w-full" required maxLength={100} value={cadence.timeZone} placeholder="Asia/Shanghai"
          onChange={(event) => { setPreview([]); setCadence({ ...cadence, timeZone: event.target.value }) }} />
      </label>
      {preview.length > 0 && <p className="text-ui-sm text-qn-muted">
        {t('接下来三次运行')} {preview.map((at) => formatTime(at, cadence.timeZone)).join(' · ')}
      </p>}
      <Checkbox checked={enabled} onChange={setEnabled}>{t('启用后，目标机将自动发送这段提示词')}</Checkbox>
    </form>
  </Modal>
}

function HistoryDialog({ project, task, close }: {
  project: ScheduleProject; task: ScheduleSummary; close: () => void
}) {
  const { targetId, path: cwd } = project
  const load = useCallback(() => scheduleCall(targetId, 'schedule.runs', { id: task.id, cwd }), [targetId, task.id, cwd])
  const { data, error } = useScheduleData(targetId, load)
  const openRun = (threadId: string, agent: AgentKind) => {
    close()
    const targets = useTargets.getState()
    if (targets.selectedId !== targetId) targets.select(targetId)
    const codex = useCodex.getState()
    if (codex.currentTargetId !== targetId || codex.currentCwd !== cwd) void useProjects.getState().select(project)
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
