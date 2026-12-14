import { useEffect, useState, type FormEvent } from 'react'
import { t } from '@qn/codex-client'
import {
  defaultScheduleAccess, formatScheduleSkillTokens, parseScheduleKind, scheduleAccessModes, scheduleKinds,
  scheduleSkillsInPrompt, supportsAutoResetCredit, SCHEDULE_WARMUP_PROMPT,
  type AgentKind, type ScheduleAccessMode, type ScheduleCadence, type ScheduleInput, type ScheduleKind,
  type ScheduleSkill, type ScheduleSummary,
} from '@qn/protocol'
import { Select } from '../../components/primitives'
import { Checkbox, Modal } from '../../components/ui'
import { applyThreadPrefs } from '../../lib/threadPrefs'
import { threadListFor, useCodex } from '../../store/codex'
import { useThreadPrefs } from '../../store/threadPrefs'
import { isSamePath, toWorkspaceRoot } from '../explorer/treeModel'
import { useSettings } from '../settings/settingsStore'
import { effortHint, effortLabel, localizeModelDescription } from '../../lib/models'
import { AccessModeIcon } from '../access/accessIcons'
import {
  accessHint, accessLabels, AGENTS, formatTime, kindHint, kindLabels, scheduleCall, scheduleError, type ScheduleProject,
} from './scheduleApi'
import { useScheduleModels } from './useScheduleModels'
import { ScheduleTimeField, scheduleTimeFormat } from './ScheduleTimeField'
import { SchedulePrompt } from './SchedulePrompt'

export function projectOption(project: ScheduleProject) {
  return {
    value: project.id,
    label: <span className="block truncate">{project.name} · {project.targetName}</span>,
    description: project.path,
  }
}

export function ScheduleEditor({ task, projects, initialProject, onClose, onSave }: {
  task?: ScheduleSummary
  projects: readonly ScheduleProject[]
  initialProject?: ScheduleProject
  onClose: () => void
  onSave: (project: ScheduleProject, input: ScheduleInput) => Promise<void>
}) {
  const [name, setName] = useState(task?.name ?? '')
  // 预热任务存的是固定提示词，切回提示词任务时不该把它带进输入框。
  const [prompt, setPrompt] = useState(() => task?.kind === 'warmup'
    ? '' : formatScheduleSkillTokens(task?.prompt ?? '', task?.skills, '/'))
  const [pickedSkills, setPickedSkills] = useState<ScheduleSkill[]>(task?.skills ?? [])
  const [projectId, setProjectId] = useState(initialProject?.trusted ? initialProject.id : '')
  const project = projects.find(({ id }) => id === projectId)
  const targetId = project?.targetId ?? ''
  const cwd = project?.path ?? ''
  const settings = useSettings((state) => state.settings.agents[targetId])
  const agents = (Object.keys(AGENTS) as AgentKind[]).map((value) => ({
    value, label: AGENTS[value], disabled: settings?.[value]?.enabled === false,
  }))
  const [agent, setAgent] = useState<AgentKind>(task?.agent ?? agents.find((item) => !item.disabled)?.value ?? 'codex')
  const [kindChoice, setKindChoice] = useState<ScheduleKind>(task?.kind ?? 'prompt')
  // 切到没有额度窗口的 Agent 后回到提示词任务。
  const kind = parseScheduleKind(agent, kindChoice)
  const warmup = kind === 'warmup'
  const kinds = scheduleKinds(agent)
  const [autoRedeem, setAutoRedeem] = useState(task?.autoRedeemResetCredit === true)
  const [resetCreditAcknowledged, setResetCreditAcknowledged] = useState(false)
  const redeemable = supportsAutoResetCredit(agent)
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
  const [model, setModel] = useState(task?.model ?? '')
  const [effort, setEffort] = useState(task?.effort ?? '')
  const [accessChoice, setAccessChoice] = useState<ScheduleAccessMode | null>(task?.access ?? null)
  const [fullAccessAcknowledged, setFullAccessAcknowledged] = useState(false)
  const { models, loading: modelsLoading } = useScheduleModels(targetId, agent)
  // 已保存但目标上已不存在的模型也要显示，避免编辑时被悄悄换掉。
  const modelOptions = models.filter((item) => !item.hidden || item.model === model)
  const selectedModel = models.find((item) => item.model === model)
  const efforts = selectedModel?.efforts ?? []
  const accessModes = scheduleAccessModes(agent)
  // 切换 Agent 后沿用仍然支持的档位，否则回到该 Agent 的默认档位。
  const access = accessChoice && accessModes.includes(accessChoice) ? accessChoice : defaultScheduleAccess(agent)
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
    if (agent === 'pi' && !piAcknowledged) return t('请确认 Pi 的工具执行权限')
    if (!warmup && access === 'fullAccess' && !fullAccessAcknowledged) return t('请确认定时任务使用完全访问')
    if (redeemable && autoRedeem && !resetCreditAcknowledged) return t('请确认额度耗尽时自动使用重置卡')
    if (!warmup && continuing && !selectedThread) return t('请选择此 Agent 的已有对话')
    if (!warmup && !prompt.trim()) return t('请填写每次运行时要发送的提示词。')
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
      await onSave(project, {
        id: task?.id, cwd, name, agent, kind,
        // 预热的提示词、对话、技能与模型都由目标机按最小开销固定。
        prompt: warmup ? SCHEDULE_WARMUP_PROMPT : prompt,
        threadId: warmup || !continuing ? null : threadId,
        skills: warmup ? [] : scheduleSkillsInPrompt(prompt, pickedSkills),
        cadence, enabled, access,
        model: warmup ? null : model || null, effort: warmup ? null : model && effort ? effort : null,
        piAcknowledged, fullAccessAcknowledged,
        ...(redeemable ? { autoRedeemResetCredit: autoRedeem, resetCreditAcknowledged } : {}),
      })
    } catch (err) {
      setError(scheduleError(err))
      setSaving(false)
    }
  }

  const weekdays = Array.from({ length: 7 }, (_, day) => ({
    value: String(day),
    label: new Intl.DateTimeFormat(undefined, { weekday: 'long', timeZone: 'UTC' }).format(Date.UTC(2026, 0, 4 + day)),
  }))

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
          onValueChange={(value) => {
            setProjectId(value); setThreadId(''); setPickedSkills([]); setPiAcknowledged(false); setPreview([]); setPreviewError('')
          }} />
        {!project && <p className="text-qn-muted">{t('新建定时任务需要已连接且受信任的项目。')}</p>}
      </div>
      <label className="block space-y-1">
        <span>{t('任务名称')} <span aria-hidden="true">*</span></span>
        <input className="qn-input w-full" value={name} maxLength={120} required onChange={(event) => setName(event.target.value)} />
      </label>
      <div className="space-y-1">
        <span>Agent</span>
        <Select value={agent} aria-label="Agent" className="w-full"
          onValueChange={(value) => {
            setAgent(value as AgentKind); setThreadId(''); setPickedSkills([]); setModel(''); setEffort('')
            setPiAcknowledged(false); setFullAccessAcknowledged(false)
            setAutoRedeem(false); setResetCreditAcknowledged(false)
          }}
          options={agents} />
        {/* 有权限档位的 Agent 由下方「权限」说明；这里只提示没有档位的 pi。 */}
        {accessModes.length === 0 && <p className="text-qn-warn">{t('Pi 没有逐次审批，工具按 Pi 自身配置执行。')}</p>}
        {settings?.[agent]?.enabled === false && <p className="text-qn-warn">{t('目标中的 Agent 已停用')}</p>}
      </div>
      {kinds.length > 1 && <div className="space-y-1">
        <span>{t('任务类型')}</span>
        <Select aria-label={t('任务类型')} value={kind} className="w-full"
          options={kinds.map((value) => ({ value, label: kindLabels[value] }))}
          onValueChange={(value) => { setKindChoice(value as ScheduleKind); setFullAccessAcknowledged(false) }} />
        <p className="text-qn-muted">{kindHint(agent, kind)}</p>
      </div>}
      {!warmup && <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <span>{t('模型')}</span>
          <Select aria-label={t('模型')} value={model} className="w-full"
            placeholder={modelsLoading ? t('正在加载模型…') : t('跟随 Agent 配置')}
            disabled={!project || (!modelOptions.length && !model)}
            options={[
              { value: '', label: t('跟随 Agent 配置') },
              ...modelOptions.map((item) => ({
                value: item.model,
                label: <span className="block truncate">{t(item.displayName)}</span>,
                description: localizeModelDescription(item.description),
              })),
              ...(model && !selectedModel ? [{ value: model, label: <span className="block truncate">{model}</span> }] : []),
            ]}
            onValueChange={(value) => { setModel(value); setEffort('') }} />
          {model && !selectedModel && !modelsLoading && <p className="text-qn-warn">{t('目标上没有这个模型，运行时会失败。')}</p>}
        </div>
        <div className="space-y-1">
          <span>{t('推理强度')}</span>
          <Select aria-label={t('推理强度')} value={effort} className="w-full"
            placeholder={t('跟随模型默认')} disabled={!efforts.length}
            options={[
              { value: '', label: t('跟随模型默认') },
              // 档位说明按界面语言本地化，和输入区的模型选择器用同一份文案。
              ...efforts.map((item) => ({
                value: item.value, label: effortLabel(item.value), description: effortHint(item.value, item.description),
              })),
            ]}
            onValueChange={setEffort} />
        </div>
      </div>}
      {!warmup && accessModes.length > 0 && <div className="space-y-1">
        <span>{t('权限')}</span>
        <Select aria-label={t('权限')} value={access} className="w-full"
          options={accessModes.map((mode) => ({
            value: mode,
            // 图标与输入区的访问模式按钮一致，下拉收起时也能一眼看出当前档位。
            label: <span className="flex min-w-0 items-center gap-2"><AccessModeIcon mode={mode} /><span className="truncate">{accessLabels[mode]}</span></span>,
          }))}
          onValueChange={(value) => { setAccessChoice(value as ScheduleAccessMode); setFullAccessAcknowledged(false) }} />
        <p className={access === 'fullAccess' ? 'text-qn-warn' : 'text-qn-muted'}>{accessHint(agent, access)}</p>
      </div>}
      {!warmup && access === 'fullAccess' && <Checkbox checked={fullAccessAcknowledged} onChange={setFullAccessAcknowledged}>
        {t('我确认该任务每次运行都跳过审批，可访问本项目所在主机的文件、命令和网络')}
      </Checkbox>}
      {agent === 'pi' && <Checkbox checked={piAcknowledged} onChange={setPiAcknowledged}>
        {t('我确认允许 Pi 在此项目中按自身配置执行工具')}
      </Checkbox>}
      {redeemable && <div className="space-y-1">
        <Checkbox checked={autoRedeem} onChange={(value) => { setAutoRedeem(value); setResetCreditAcknowledged(false) }}>
          {t('额度耗尽时自动使用一张 Codex 重置卡')}
        </Checkbox>
        <p className={autoRedeem ? 'text-qn-warn' : 'text-qn-muted'}>
          {t('同一个五小时窗口最多用掉一张卡；卡用完后任务按原来的限额规则暂停。')}
        </p>
      </div>}
      {redeemable && autoRedeem && <Checkbox checked={resetCreditAcknowledged} onChange={setResetCreditAcknowledged}>
        {t('我确认该任务无人值守时可以动用我账号里的重置卡')}
      </Checkbox>}
      {!warmup && <div className="space-y-1">
        <span>{t('对话方式')}</span>
        <Select aria-label={t('对话方式')} value={conversationMode} className="w-full"
          options={[{ value: 'new', label: t('每次新建对话') }, { value: 'continue', label: t('继续已有对话') }]}
          onValueChange={(value) => setConversationMode(value === 'continue' ? 'continue' : 'new')} />
      </div>}
      {!warmup && continuing && project && <div className="space-y-1">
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
      {warmup
        ? <p className="text-qn-muted">{t('预热每次都新建一个临时对话，只发一句最短的提示词，不读写项目文件。')}</p>
        : <SchedulePrompt key={JSON.stringify([targetId, cwd, agent])} agent={agent} targetId={targetId} cwd={cwd}
          value={prompt} disabled={saving} skillPickerDisabled={settings?.[agent]?.enabled === false} onChange={setPrompt}
          onPick={(skill) => setPickedSkills((current) => [...current.filter(({ name }) => name !== skill.name), skill])} />}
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
      <Checkbox checked={enabled} onChange={setEnabled}>
        {warmup ? t('启用后，目标机将按时预热额度') : t('启用后，目标机将自动发送这段提示词')}
      </Checkbox>
    </form>
  </Modal>
}
