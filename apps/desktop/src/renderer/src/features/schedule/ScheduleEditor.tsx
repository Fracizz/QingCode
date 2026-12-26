import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { t } from '@qn/codex-client'
import {
  defaultScheduleAccess, formatScheduleSkillTokens, parseScheduleKind, scheduleAccessModes, scheduleKinds,
  scheduleSkillsInPrompt, SCHEDULE_INTERVAL_HOURS, SCHEDULE_WARMUP_PROMPT,
  type AgentKind, type ScheduleAccessMode, type ScheduleCadence, type ScheduleInput, type ScheduleKind,
  type ScheduleSkill, type ScheduleSummary,
} from '@qn/protocol'
import { AgentIcon } from '../../components/AgentIcon'
import { Select } from '../../components/primitives'
import { SearchSelect, type SearchSelectOption } from '../../components/SearchSelect'
import { Checkbox, Modal } from '../../components/ui'
import { applyThreadPrefs } from '../../lib/threadPrefs'
import { threadListFor, useCodex } from '../../store/codex'
import { useThreadPrefs } from '../../store/threadPrefs'
import { isSamePath, toWorkspaceRoot } from '../explorer/treeModel'
import { InfoBlock, Segmented, SwitchField } from '../settings/fields'
import { useSettings } from '../settings/settingsStore'
import { effortHint, effortLabel, localizeModelDescription } from '../../lib/models'
import { AccessModeIcon } from '../access/accessIcons'
import {
  accessHint, accessLabels, AGENTS, dayTimesText, describeTime, expiredOnce, kindHint, kindLabels, scheduleCall, scheduleError, weekdayName,
  type ScheduleProject,
} from './scheduleApi'
import { useScheduleThreadTitle } from './ScheduleName'
import { useScheduleModels } from './useScheduleModels'
import { FieldName, ScheduleTimeField, scheduleTimeFormat } from './ScheduleTimeField'
import { SchedulePrompt, useScheduleSkills } from './SchedulePrompt'
import { systemTimeZone, timeZoneOptions } from './timeZones'

function projectOption(project: ScheduleProject) {
  return {
    value: project.id,
    label: `${project.name} · ${project.targetName}`,
    description: project.path,
  }
}

const KINDS: readonly ScheduleKind[] = ['prompt', 'warmup', 'resetCredit']

type ChatSend = {
  threadId: string
  title?: string
  agent: AgentKind
  prompt?: string
  skills?: ScheduleSkill[]
  model?: string | null
  effort?: string | null
  access?: ScheduleAccessMode
}

function today() {
  const at = new Date()
  return [at.getFullYear(), at.getMonth() + 1, at.getDate()].map((part) => String(part).padStart(2, '0')).join('-')
}

/** 表单分组：标题说明这一组决定什么，组间用分隔线隔开。 */
function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId()
  return <section aria-labelledby={id} className="space-y-3 border-t border-qn-border pt-4">
    <h3 id={id} className="font-medium text-qn-text">{title}</h3>
    {children}
  </section>
}

/** 一个表单项：名称、控件和说明。控件自带 aria-label，名称只供阅读。 */
function Field({ name, required, children }: { name: string; required?: boolean; children: ReactNode }) {
  return <div className="min-w-0 space-y-1">
    <FieldName required={required}>{name}</FieldName>
    {children}
  </div>
}

/** 控件下方的说明，warn 用于需要留意的后果。 */
function Hint({ warn, children }: { warn?: boolean; children: ReactNode }) {
  return <p className={`text-ui-sm leading-5 ${warn ? 'text-qn-warn' : 'text-qn-muted'}`}>{children}</p>
}

export function ScheduleEditor({ task, projects, initialProject, chatSend, onClose, onSave }: {
  task?: ScheduleSummary
  projects: readonly ScheduleProject[]
  initialProject?: ScheduleProject
  chatSend?: ChatSend
  onClose: () => void
  onSave: (project: ScheduleProject, input: ScheduleInput) => Promise<void>
}) {
  const fixedChat = chatSend ?? (task?.chatSend && task.threadId ? { threadId: task.threadId, agent: task.agent } : undefined)
  const [name, setName] = useState(task?.name ?? (fixedChat ? t('定时发送') : ''))
  // 预热任务存的是固定提示词，切回提示词任务时不该把它带进输入框。
  const [prompt, setPrompt] = useState(() => task?.kind && task.kind !== 'prompt'
    ? '' : formatScheduleSkillTokens(task?.prompt ?? chatSend?.prompt ?? '', task?.skills ?? chatSend?.skills, '/'))
  const [pickedSkills, setPickedSkills] = useState<ScheduleSkill[]>(task?.skills ?? chatSend?.skills ?? [])
  const [projectId, setProjectId] = useState(initialProject?.trusted ? initialProject.id : '')
  const project = projects.find(({ id }) => id === projectId)
  const targetId = project?.targetId ?? ''
  const cwd = project?.path ?? ''
  const settings = useSettings((state) => state.settings.agents[targetId])
  const [kind, setKind] = useState<ScheduleKind>(task ? parseScheduleKind(task.agent, task.kind) : 'prompt')
  const custom = kind === 'prompt'
  const resetCredit = kind === 'resetCredit'
  // 先选任务类型，再列出支持它的 Agent：没有额度窗口的 Agent 不出现在预热里，重置卡只有 Codex 有。
  const agentsFor = (value: ScheduleKind) => (Object.keys(AGENTS) as AgentKind[])
    .filter((item) => scheduleKinds(item).includes(value))
    .map((item) => ({ value: item, label: AGENTS[item], icon: <AgentIcon agent={item} size={14} />, disabled: settings?.[item]?.enabled === false }))
  const agents = agentsFor(kind)
  const [agent, setAgent] = useState<AgentKind>(task?.agent ?? fixedChat?.agent ?? agents.find((item) => !item.disabled)?.value ?? 'codex')
  const [onceSupported, setOnceSupported] = useState(task?.cadence?.frequency === 'once' || !!chatSend)
  const [resetCreditAcknowledged, setResetCreditAcknowledged] = useState(false)
  const knownSkills = useScheduleSkills(targetId, agent, cwd)?.items
  const [conversationMode, setConversationMode] = useState<'new' | 'continue'>(task?.threadId || fixedChat ? 'continue' : 'new')
  const [threadId, setThreadId] = useState(task?.threadId ?? fixedChat?.threadId ?? '')
  const threadList = useCodex((state) => threadListFor(state, targetId, cwd))
  const refreshThreads = useCodex((state) => state.refreshThreads)
  const threadPrefs = useThreadPrefs((state) => state.byTarget[targetId])
  const continuing = conversationMode === 'continue'
  const threads = continuing ? applyThreadPrefs(threadList?.threads ?? [], threadPrefs, project?.id)
    .filter((thread) => thread.agent === agent && isSamePath(toWorkspaceRoot(cwd), toWorkspaceRoot(thread.cwd))) : []
  const selectedThread = threads.find((thread) => thread.id === threadId)
  const listedTitle = useScheduleThreadTitle(targetId, cwd, agent, fixedChat?.threadId)
  const chatTitle = listedTitle || chatSend?.title || (fixedChat && `#${fixedChat.threadId.slice(-4)}`)
  const [enabled, setEnabled] = useState(task?.enabled ?? !!fixedChat)
  const [piAcknowledged, setPiAcknowledged] = useState(false)
  const [model, setModel] = useState(task ? task.model ?? '' : chatSend?.model ?? '')
  const [effort, setEffort] = useState(task ? task.effort ?? '' : chatSend?.effort ?? '')
  const [accessChoice, setAccessChoice] = useState<ScheduleAccessMode | null>(task?.access ?? chatSend?.access ?? null)
  const [fullAccessAcknowledged, setFullAccessAcknowledged] = useState(false)
  const { models, loading: modelsLoading } = useScheduleModels(targetId, agent)
  // 已保存但目标上已不存在的模型也要显示，避免编辑时被悄悄换掉。
  const modelOptions = models.filter((item) => !item.hidden || item.model === model)
  const selectedModel = models.find((item) => item.model === model)
  const efforts = selectedModel?.efforts ?? []
  const accessModes = scheduleAccessModes(agent)
  // 切换 Agent 后沿用仍然支持的档位，否则回到该 Agent 的默认档位。
  const access = accessChoice && accessModes.includes(accessChoice) ? accessChoice : defaultScheduleAccess(agent)
  const [baseCadence, setCadence] = useState<ScheduleCadence>(() => {
    if (task?.cadence) return expiredOnce(task, Date.now()) ? { ...task.cadence, date: today(), time: '' } : task.cadence
    return {
      frequency: fixedChat ? 'once' : 'weekdays', time: fixedChat ? '' : '09:00', timeZone: systemTimeZone(), weekday: 1,
      date: today(),
    }
  })
  // 间隔只用于预热。新建时默认与五小时窗口衔接，已有的单次预热任务保持原样。
  const [intervalHours, setIntervalHours] = useState(task?.kind === 'warmup' ? task.cadence?.intervalHours ?? 0 : 5)
  const cadence = useMemo<ScheduleCadence>(() => ({
    ...baseCadence,
    frequency: kind !== 'prompt' && baseCadence.frequency === 'once' ? 'weekdays' : baseCadence.frequency,
    intervalHours: kind === 'warmup' && intervalHours ? intervalHours : undefined,
  }), [baseCadence, kind, intervalHours])
  // 四百多个时区的偏移要逐个计算，打开下拉时才生成。
  const [timeZones, setTimeZones] = useState<SearchSelectOption[]>([])
  const [preview, setPreview] = useState<number[]>([])
  const [previewError, setPreviewError] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const validTime = scheduleTimeFormat.test(cadence.time)
  const once = cadence.frequency === 'once'
  const validDate = !!cadence.date && /^\d{4}-\d{2}-\d{2}$/.test(cadence.date)
  const previewReady = !resetCredit && !!targetId && validTime && !!cadence.timeZone && (!once || validDate)

  function changeAgent(value: AgentKind): void {
    setAgent(value); setThreadId(''); setPickedSkills([]); setModel(''); setEffort('')
    setPiAcknowledged(false); setFullAccessAcknowledged(false)
    setResetCreditAcknowledged(false)
  }

  function changeKind(value: ScheduleKind): void {
    setKind(value); setFullAccessAcknowledged(false); setResetCreditAcknowledged(false)
    const supported = agentsFor(value)
    if (supported.some((item) => item.value === agent)) return
    const next = supported.find((item) => !item.disabled) ?? supported[0]
    if (next) changeAgent(next.value)
  }

  function saveBlocker(): string {
    if (!project) return t('新建定时任务需要已连接且受信任的项目。')
    if (!name.trim()) return t('请填写任务名称。')
    if (settings?.[agent]?.enabled === false) return t('请选择已启用的 Agent。')
    if (agent === 'pi' && !piAcknowledged) return t('请确认 Pi 的工具执行权限')
    if (custom && access === 'fullAccess' && !fullAccessAcknowledged) return t('请确认定时任务使用完全访问')
    if (resetCredit) return resetCreditAcknowledged ? '' : t('请确认在重置卡过期前自动使用')
    if (custom && continuing && !selectedThread && !fixedChat) return t('请选择此 Agent 的已有对话')
    if (custom && !prompt.trim()) return t('请填写每次运行时要发送的提示词。')
    if (!cadence.time) return t('请填写运行时间。')
    if (!validTime) return t('请以 HH:MM 格式填写运行时间。')
    if (!cadence.timeZone) return t('请填写时区。')
    if (once && !validDate) return t('请以 YYYY-MM-DD 格式填写运行日期。')
    if (once && !preview.length && !previewError) return t('正在核对运行时间…')
    return previewError
  }
  const blocker = saveBlocker()
  const feedback = saving ? t('保存中…') : blocker || error
  const feedbackFailed = !saving && !!feedback && feedback === (blocker ? previewError : error)

  useEffect(() => {
    if (!fixedChat && continuing && targetId && cwd && !threadListFor(useCodex.getState(), targetId, cwd)?.loading) {
      void refreshThreads({ targetId, cwd })
    }
  }, [!!fixedChat, continuing, refreshThreads, targetId, cwd])

  useEffect(() => {
    if (!targetId || fixedChat || task?.cadence?.frequency === 'once') return
    let disposed = false
    setOnceSupported(false)
    void scheduleCall(targetId, 'schedule.capabilities', {}).then((features) => {
      if (!disposed) setOnceSupported(features?.once === true)
    }, () => undefined)
    return () => { disposed = true }
  }, [targetId, !!fixedChat, task?.cadence?.frequency])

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
        // 预热的提示词、对话、技能与模型都由目标机按最小开销固定；重置卡任务不发提示词，也没有定时规则。
        prompt: custom ? prompt : resetCredit ? '' : SCHEDULE_WARMUP_PROMPT,
        threadId: custom && continuing ? threadId : null,
        // 手输的已知技能也随任务保存，同名时以已选技能的路径为准。
        skills: custom ? scheduleSkillsInPrompt(prompt, [...(knownSkills ?? []), ...pickedSkills]) : [],
        enabled: chatSend ? true : enabled, access,
        ...(fixedChat ? { chatSend: true } : {}),
        model: custom && model ? model : null, effort: custom && model && effort ? effort : null,
        piAcknowledged, fullAccessAcknowledged,
        ...(resetCredit ? { resetCreditAcknowledged } : { cadence }),
      })
    } catch (err) {
      setError(scheduleError(err))
      setSaving(false)
    }
  }

  const projectOptions = useMemo(() => projects.map(projectOption), [projects])
  const weekdays = Array.from({ length: 7 }, (_, day) => ({ value: String(day), label: weekdayName(day, 'long') }))

  return <Modal title={fixedChat ? t('定时发送') : task ? t('编辑定时任务') : t('新建定时任务')} onClose={saving ? undefined : onClose} width="max-w-xl"
    description={resetCredit ? t('不用设置运行时间，目标机按重置卡的过期时间处理。') : t('每次运行都会消耗你的 Agent 额度。')}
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
    <form id="qn-schedule-form" className="space-y-4" onSubmit={(event) => { void submit(event) }}>
      {!fixedChat && <Field name={t('任务类型')}>
        <Segmented ariaLabel={t('任务类型')} value={kind} className="grid w-full"
          options={KINDS.map((value) => ({ value, label: kindLabels[value] }))} onChange={changeKind} />
        <Hint>{kindHint(agent, kind)}</Hint>
      </Field>}
      {!fixedChat && <div className="grid grid-cols-[minmax(0,1fr)_10rem] gap-3">
        <label className="block min-w-0 space-y-1">
          <FieldName required>{t('任务名称')}</FieldName>
          <input className="qn-input w-full" value={name} maxLength={120} required placeholder={t('例如：每日代码审查')}
            onChange={(event) => setName(event.target.value)} />
        </label>
        <Field name="Agent">
          <Select value={agent} aria-label="Agent" className="w-full"
            onValueChange={(value) => changeAgent(value as AgentKind)}
            options={agents} />
        </Field>
        {/* 有权限档位的 Agent 由下方「权限」说明；这里只提示没有档位的 pi。 */}
        {(accessModes.length === 0 || settings?.[agent]?.enabled === false) && <div className="col-span-2">
          {accessModes.length === 0 && <Hint warn>{t('Pi 没有逐次审批，工具按 Pi 自身配置执行。')}</Hint>}
          {settings?.[agent]?.enabled === false && <Hint warn>{t('目标中的 Agent 已停用')}</Hint>}
        </div>}
      </div>}
      {!fixedChat && <Field name={t('项目')} required>
        <SearchSelect label={t('项目')} value={project?.id ?? ''} options={projectOptions}
          searchLabel={t('搜索项目名称或路径')} searchPlaceholder={t('搜索项目名称或路径')} emptyText={t('没有匹配的项目')}
          placeholder={t('选择已信任的项目')} disabled={!!task || saving}
          onValueChange={(value) => {
            setProjectId(value); setThreadId(''); setPickedSkills([]); setPiAcknowledged(false); setResetCreditAcknowledged(false)
            if (baseCadence.frequency === 'once') setCadence({ ...baseCadence, frequency: 'weekdays' })
            setPreview([]); setPreviewError('')
          }} />
        {resetCredit && <Hint>{t('重置卡属于目标机上的 Codex 账号，项目只用来确定目标机和归类任务。')}</Hint>}
      </Field>}
      {custom && <Section title={t('运行内容')}>
        <SchedulePrompt key={JSON.stringify([targetId, cwd, agent])} agent={agent} targetId={targetId} cwd={cwd}
          value={prompt} disabled={saving} skillPickerDisabled={settings?.[agent]?.enabled === false} onChange={setPrompt}
          onPick={(skill) => setPickedSkills((current) => [...current.filter(({ name }) => name !== skill.name), skill])} />
        <div className="grid grid-cols-2 gap-3">
          <Field name={t('模型')}>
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
            {model && !selectedModel && !modelsLoading && <Hint warn>{t('目标上没有这个模型，运行时会失败。')}</Hint>}
          </Field>
          <Field name={t('推理强度')}>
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
          </Field>
          {!fixedChat && <Field name={t('对话方式')}>
            <Select aria-label={t('对话方式')} value={conversationMode} className="w-full"
              options={[{ value: 'new', label: t('每次新建对话') }, { value: 'continue', label: t('继续已有对话') }]}
              onValueChange={(value) => setConversationMode(value === 'continue' ? 'continue' : 'new')} />
          </Field>}
          {accessModes.length > 0 && <Field name={t('权限')}>
            <Select aria-label={t('权限')} value={access} className="w-full"
              options={accessModes.map((mode) => ({
                value: mode,
                // 图标与输入区的访问模式按钮一致，下拉收起时也能一眼看出当前档位。
                label: <span className="flex min-w-0 items-center gap-2"><AccessModeIcon mode={mode} /><span className="truncate">{accessLabels[mode]}</span></span>,
              }))}
              onValueChange={(value) => { setAccessChoice(value as ScheduleAccessMode); setFullAccessAcknowledged(false) }} />
          </Field>}
        </div>
        {fixedChat && chatTitle && <Hint>{t('将发送到 {thread}', { thread: chatTitle })}</Hint>}
        {!fixedChat && continuing && project && <Field name={t('选择对话')} required>
          <Select aria-label={t('选择对话')} value={selectedThread?.id ?? ''} onValueChange={setThreadId}
            className="w-full" placeholder={t('选择当前项目的对话')} disabled={!threads.length}
            options={threads.map((thread) => ({
              value: thread.id, label: <span className="block truncate">{thread.title}</span>,
              description: thread.updatedAt > 0 ? describeTime(thread.updatedAt) : undefined,
            }))} />
          {threadList?.loading && <Hint>{t('正在加载对话…')}</Hint>}
          {threadList?.error && <p role="alert" className="text-ui-sm text-qn-danger">{threadList.error}</p>}
          {threadList && !threadList.loading && !threadList.error && (threadId && !selectedThread
            ? <Hint warn>{t('所选对话已不可用，请重新选择。')}</Hint>
            : !threads.length && <Hint>{t('当前项目没有此 Agent 的已有对话。')}</Hint>)}
        </Field>}
        {accessModes.length > 0 && <Hint warn={access === 'fullAccess'}>{accessHint(agent, access)}</Hint>}
        {access === 'fullAccess' && <Checkbox checked={fullAccessAcknowledged} onChange={setFullAccessAcknowledged}>
          {t('我确认该任务每次运行都跳过审批，可访问本项目所在主机的文件、命令和网络')}
        </Checkbox>}
        {agent === 'pi' && <Checkbox checked={piAcknowledged} onChange={setPiAcknowledged}>
          {t('我确认允许 Pi 在此项目中按自身配置执行工具')}
        </Checkbox>}
      </Section>}
      {!resetCredit && <Section title={t('时间安排')}>
        <div className={`grid gap-3 ${cadence.frequency === 'weekly' ? 'grid-cols-3' : 'grid-cols-2'}`}>
          {!fixedChat && <Field name={t('频率')}>
            <Select aria-label={t('频率')} value={cadence.frequency} className="w-full"
              options={[
                { value: 'daily', label: t('每天') }, { value: 'weekdays', label: t('工作日') }, { value: 'weekly', label: t('每周') },
                ...(custom && onceSupported ? [{ value: 'once', label: t('只运行一次') }] : []),
              ]}
              onValueChange={(value) => { setPreview([]); setCadence({ ...cadence, frequency: value as ScheduleCadence['frequency'], weekday: cadence.weekday ?? 1, date: cadence.date || today() }) }} />
          </Field>}
          {once && <Field name={t('运行日期')} required>
            <input aria-label={t('运行日期')} value={cadence.date ?? ''} placeholder="YYYY-MM-DD" maxLength={10}
              className="qn-input w-full" onChange={(event) => { setPreview([]); setCadence({ ...cadence, date: event.target.value }) }} />
          </Field>}
          {cadence.frequency === 'weekly' && <Field name={t('星期')}>
            <Select aria-label={t('星期')} value={String(cadence.weekday ?? 1)} className="w-full"
              options={weekdays} onValueChange={(day) => setCadence({ ...cadence, weekday: Number(day) })} />
          </Field>}
          <ScheduleTimeField value={cadence.time} onChange={(time) => { if (once) setPreview([]); setCadence({ ...cadence, time }) }} />
        </div>
        {kind === 'warmup' && <Field name={t('当天重复')}>
          <Select aria-label={t('当天重复')} value={String(intervalHours)} className="w-full"
            options={[
              { value: '0', label: t('只运行一次') },
              ...SCHEDULE_INTERVAL_HOURS.map((hours) => ({ value: String(hours), label: t('每 {hours} 小时一次', { hours }) })),
            ]}
            onValueChange={(value) => setIntervalHours(Number(value))} />
          {cadence.intervalHours && validTime && <Hint>
            {t('当天运行 {times}。上次预热的五小时窗口还没重置时，会顺延或跳过。', { times: dayTimesText(cadence) })}
          </Hint>}
        </Field>}
        <Field name={t('时区')} required>
          <SearchSelect label={t('时区')} value={cadence.timeZone} options={timeZones} disabled={saving}
            searchLabel={t('搜索时区')} searchPlaceholder={t('英文城市名、时区名称或 UTC 偏移')} emptyText={t('没有匹配的时区')}
            onOpen={() => setTimeZones(timeZoneOptions(cadence.timeZone))}
            onValueChange={(timeZone) => { setPreview([]); setCadence({ ...cadence, timeZone }) }} />
        </Field>
        {preview.length > 0 && <InfoBlock>
          {once ? t('预计发送时间') : t('接下来三次运行')}
          <span className="ml-2 text-qn-text tabular-nums">{preview.map((at) => describeTime(at, cadence.timeZone)).join(' · ')}</span>
        </InfoBlock>}
        {once && <Hint>{t('目标离线或对话有待处理事项时，恢复空闲后补发。最多等待 12 小时。')}</Hint>}
      </Section>}
      {!chatSend && <div className="space-y-3 border-t border-qn-border pt-4">
        {resetCredit && <Checkbox checked={resetCreditAcknowledged} onChange={setResetCreditAcknowledged}>
          {t('我确认目标机可以在无人值守时动用我账号里的重置卡')}
        </Checkbox>}
        <SwitchField checked={enabled} onChange={setEnabled}
          label={resetCredit ? t('启用后，目标机将在重置卡过期前自动使用')
            : kind === 'warmup' ? t('启用后，目标机将按时预热额度') : t('启用后，目标机将自动发送这段提示词')} />
      </div>}
    </form>
  </Modal>
}
