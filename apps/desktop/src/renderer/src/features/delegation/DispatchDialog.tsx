// 派发对话框（T55 §12.3）：写任务、点选执行方卡片、选方式与基线，派发后立即关闭，进度在托盘和侧栏显示。
// 有发起对话时默认「交给当前对话安排」：主控看得到上下文，由它为每个执行方各写一份说明再派出（参照 Orca 的主控编排）；
// 「直接派发」把原文发给每个执行方，backend 会附上各自的身份与分工提示。
import { useEffect, useId, useMemo, useRef, useState, type MouseEvent } from 'react'
import { Check, ChevronDown, ChevronRight, FileText, FolderGit2, GitBranch, MessagesSquare, RefreshCw, Send } from 'lucide-react'
import { projectPathKey, t } from '@qn/codex-client'
import { delegationAccessModes, type AgentKind, type ScheduleAccessMode } from '@qn/protocol'
import type { DelegationCandidate } from '../../../../shared/backendApi'
import { effortHint, effortLabel, localizeModelDescription } from '../../lib/models'
import { modelOptionsFor, useScheduleModels } from '../schedule/useScheduleModels'
import { AgentIcon } from '../../components/AgentIcon'
import { StatusDot } from '../../components/StatusDot'
import { targetDisplayName } from '../../components/targetName'
import { ErrorNote, IconButton, Modal, Spinner } from '../../components/ui'
import { Select } from '../../components/primitives'
import { agentLabel } from '../../lib/agents'
import { BackendCallError, call } from '../../lib/backend'
import { cn } from '../../lib/cn'
import { friendlyError } from '../../lib/errors'
import { useCodex } from '../../store/codex'
import { useTerminalDock } from '../terminal/dockState'
import { fillProjectTerminal } from '../composer/projectMention'
import { openSettings } from '../settings/dialogState'
import { projectListOf, useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { accessLabels } from '../schedule/scheduleApi'
import {
  arrangeMessage, candidateUsable, dispatchBlock, dispatchErrorText, dispatchPromptTemplate, pickKey, problemLabel, shortSha, toggleCandidate, togglePick,
  pickAccess, worktreeAvailable,
  MAX_DISPATCH_WORKERS, type DispatchPick,
} from './delegationModel'
import { useDelegation, type DispatchRequest } from './delegationStore'

type Mode = 'worktree' | 'shared'
/** 每个执行方的模型与推理强度；空串表示跟随执行方 Agent 配置。 */
type PickModel = { model: string; effort: string }
const NO_MODEL: PickModel = { model: '', effort: '' }
type Route = 'arrange' | 'direct'

/** 终端刚切到前台时还没登记输入框，等两帧再填。 */
const nextFrames = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))

export function DispatchDialog({ request, onClose }: { request: DispatchRequest; onClose: () => void }) {
  const start = useDelegation((state) => state.start)
  const targets = useTargets((state) => state.targets)
  const originTarget = targets.find((item) => item.id === request.targetId)
  const project = useProjects((state) => projectListOf(state, request.targetId).projects
    .find((item) => projectPathKey(item.path) === projectPathKey(request.cwd)))
  const promptId = useId()
  const promptInput = useRef<HTMLTextAreaElement>(null)
  const [prompt, setPrompt] = useState(request.prompt ?? '')
  const [insertedTemplate, setInsertedTemplate] = useState('')
  const [candidates, setCandidates] = useState<DelegationCandidate[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [picks, setPicks] = useState<DispatchPick[]>([])
  const [directories, setDirectories] = useState<Record<string, string>>({})
  const [accessModes, setAccessModes] = useState<Record<string, ScheduleAccessMode>>({})
  const [pickModels, setPickModels] = useState<Record<string, PickModel>>({})
  const [mode, setMode] = useState<Mode>('worktree')
  const [advanced, setAdvanced] = useState(false)
  const [base, setBase] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 发起对话还在（普通对话或 Agent 终端），且该连接允许 Agent 派发时，才能交给它安排。
  const hasConversation = !!request.terminalId || (!!request.threadId && !!request.agent)
  const coordinatorAllowed = useDelegation((state) => state.savedCoordinatorTargets === 'all' || state.savedCoordinatorTargets.includes(request.targetId))
  const canArrange = hasConversation && coordinatorAllowed
  const [route, setRoute] = useState<Route>(canArrange ? 'arrange' : 'direct')
  const arrange = route === 'arrange' && canArrange

  useEffect(() => {
    let alive = true
    setCandidates(null)
    setLoadError(null)
    void call('delegation.candidates', { targetId: request.targetId, cwd: request.cwd }).then((list) => {
      if (!alive) return
      setCandidates(list)
      // 只有一个可用执行方、且只有一种可用 Agent 时直接替用户选上。
      const { agents } = useCodex.getState()
      const options = list.filter(candidateUsable).flatMap((item) => item.agents
        .filter(({ agent }) => agents[item.targetId]?.[agent]?.state !== 'unavailable')
        .map(({ agent }) => ({ targetId: item.targetId, agent })))
      setPicks((current) => current.length || options.length !== 1 ? current : options)
    }, (reason: unknown) => {
      if (alive) setLoadError(friendlyError(reason, t('读取执行方失败')))
    })
    return () => { alive = false }
  }, [request.targetId, request.cwd, reload])

  const choices = useMemo(() => (candidates ?? []).map((item) => {
    const project = item.projects?.find(({ path }) => path === directories[item.targetId])
    if (!project || project.path === item.mirror?.path) return item
    // 与源仓库不匹配的项目只开放直接运行，避免把源仓库基线导入另一仓库。
    return { ...item, problem: undefined, base: undefined,
      mirror: { path: project.path, projectName: project.name, match: 'same' as const, git: false } }
  }), [candidates, directories])
  const pickedCandidates = choices.filter((item) => picks.some((pick) => pick.targetId === item.targetId))
  const workers = picks.flatMap((pick) => {
    const candidate = choices.find(({ targetId }) => targetId === pick.targetId)
    const agent = candidate?.agents.find((entry) => entry.agent === pick.agent)
    if (!candidate?.mirror || !candidateUsable(candidate) || !agent) return []
    const access = delegationAccessModes(pick.agent).length ? pickAccess(pick.agent, accessModes[pickKey(pick)] ?? agent.access) : undefined
    const { model, effort } = pickModels[pickKey(pick)] ?? NO_MODEL
    return [{ ...pick, cwd: candidate.mirror.path, ...(access ? { access } : {}), ...(model ? { model } : {}), ...(model && effort ? { effort } : {}) }]
  })
  const fullAccess = workers.some(({ access }) => access === 'fullAccess')
  const canWorktree = worktreeAvailable(choices, picks)
  const effectiveMode: Mode = canWorktree ? mode : 'shared'
  const head = pickedCandidates.find((item) => item.base)?.base ?? candidates?.find((item) => item.base)?.base
  const missingBase = pickedCandidates.filter((item) => item.base && !item.base.present)
  const block = dispatchBlock(prompt.trim() === insertedTemplate ? '' : prompt, picks, workers.length)
  // 执行方在分工里的称呼：同一连接选了两种 Agent 时带上 Agent 名，模板、说明和安排消息用同一套称呼。
  const labels = workers.map(({ targetId, agent }) => {
    const target = targets.find((item) => item.id === targetId)
    const name = target ? targetDisplayName(target) : choices.find((item) => item.targetId === targetId)?.name ?? targetId
    return workers.some((worker) => worker.targetId === targetId && worker.agent !== agent)
      ? `${name} · ${agentLabel(agent)}` : name
  })

  const insertTemplate = () => {
    const template = dispatchPromptTemplate(labels)
    setInsertedTemplate(template)
    setPrompt(template)
    requestAnimationFrame(() => {
      const cursor = template.indexOf('\n')
      promptInput.current?.focus()
      promptInput.current?.setSelectionRange(cursor, cursor)
    })
  }

  const sendToConversation = async () => {
    // 独立工作区先由桌面把基线传到各执行方，安排消息里写确定的提交号：主控经 CLI 派发时不会中转 bundle，
    // 不带基线又会按执行方自己的 HEAD 建工作区。
    let resolvedBase = base.trim() || undefined
    if (effectiveMode === 'worktree') {
      resolvedBase = (await call('delegation.prepareBase', {
        originTargetId: request.targetId, originCwd: request.cwd, ...(resolvedBase ? { base: resolvedBase } : {}),
        workers: workers.map(({ targetId, agent, cwd }) => ({ targetId, agent, cwd })),
      })).base
    }
    // 再登记你为每个执行方确认的档位，只给这次的发起会话（终端或对话），主控随后派到这些执行方时按次取用；
    // 主控自己不能指定档位。安排没送达时撤回。
    const granted = workers.flatMap(({ targetId, agent, access }) => access ? [{ targetId, agent, access }] : [])
    const grant = granted.length ? {
      originTargetId: request.targetId,
      ...(request.terminalId ? { originTerminalId: request.terminalId } : { originThreadId: request.threadId! }),
      workers: granted, ...(fullAccess ? { fullAccessAcknowledged: true } : {}),
    } : null
    if (grant) await call('delegation.grantAccess', grant)
    const revoke = () => { if (grant) void call('delegation.revokeAccess', grant).catch(() => undefined) }
    const text = arrangeMessage({
      prompt: prompt.trim(),
      workers: workers.map(({ targetId, agent, cwd, model, effort }, index) => ({
        label: labels[index]!, targetId, agent, cwd, ...(model ? { model } : {}), ...(effort ? { effort } : {}),
      })),
      worktree: effectiveMode === 'worktree',
      ...(effectiveMode === 'worktree' && resolvedBase ? { base: resolvedBase } : {}),
    })
    let failure: string | null = null
    try {
      if (request.terminalId) {
        // 终端里的 CLI 正在写这个会话，只填进发起派发的那个终端的输入框，由用户确认后回车。
        let filled = fillProjectTerminal(request.targetId, request.cwd, text, request.terminalId)
        if (!filled) {
          useTerminalDock.getState().focus({ targetId: request.targetId, cwd: request.cwd, termId: request.terminalId })
          await nextFrames()
          filled = fillProjectTerminal(request.targetId, request.cwd, text, request.terminalId)
        }
        if (!filled) failure = t('终端当前无法输入，请切到发起派发的终端后重试。')
      } else if (!await useCodex.getState().send(text, {
        targetId: request.targetId, agent: request.agent!, threadId: request.threadId!, mode: 'queue',
      })) {
        failure = useCodex.getState().error ?? t('发送失败，请稍后重试。')
      }
    } catch (reason) {
      revoke()
      throw reason
    }
    if (failure) {
      revoke()
      setError(failure)
      return
    }
    if (request.terminalId) useTargets.setState({ notice: t('已填入终端，确认后按回车发送。') })
    onClose()
  }

  const submit = async () => {
    if (block || busy) return
    setBusy(true)
    setError(null)
    try {
      if (arrange) {
        await sendToConversation()
        return
      }
      const tasks = await start({
        originTargetId: request.targetId,
        originCwd: request.cwd,
        ...(request.threadId ? { originThreadId: request.threadId } : {}),
        ...(request.terminalId ? { originTerminalId: request.terminalId } : {}),
        prompt: prompt.trim(),
        workers: workers.map((worker, index) => ({ ...worker, label: labels[index]! })),
        ...(fullAccess ? { fullAccessAcknowledged: true } : {}),
        mode: effectiveMode,
        ...(effectiveMode === 'worktree' && base.trim() ? { base: base.trim() } : {}),
      })
      const failed = tasks.filter((task) => task.status === 'failed')
      if (tasks.length && failed.length === tasks.length) {
        const code = failed[0]!.error
        setError(dispatchErrorText(code) ?? (code ? t('派发失败：{reason}', { reason: code }) : t('派发失败')))
        return
      }
      onClose()
    } catch (reason) {
      const code = reason instanceof BackendCallError ? reason.code : undefined
      setError(dispatchErrorText(code) ?? friendlyError(reason, t('派发失败')))
    } finally {
      setBusy(false)
    }
  }

  const origin = [originTarget ? targetDisplayName(originTarget) : request.targetId, project?.name ?? request.cwd].join(' · ')

  return (
    <Modal
      title={t('派发任务')}
      description={origin}
      width="max-w-4xl"
      onClose={() => { if (!busy) onClose() }}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="min-w-0 flex-1 text-ui-sm text-qn-muted">
            {block && (prompt.trim() || picks.length) ? block
              : !arrange && picks.length > 1 ? t('每个选中的执行方都会收到同一份任务正文') : null}
          </span>
          <button type="button" className="qn-button-subtle" disabled={busy} onClick={onClose}>{t('取消')}</button>
          <button type="button" className="qn-button inline-flex items-center gap-2" disabled={!!block || busy} onClick={() => void submit()}>
            {busy ? <Spinner /> : arrange ? <MessagesSquare size={14} aria-hidden /> : <Send size={14} aria-hidden />}
            {arrange ? request.terminalId ? fullAccess ? t('以完全访问填入终端') : t('填入终端')
              : fullAccess ? t('以完全访问交给当前对话') : t('交给当前对话')
              : fullAccess ? t('以完全访问派发') : picks.length > 1 ? t('派发给 {count} 个执行方', { count: picks.length }) : t('派发')}
          </button>
        </div>
      }
    >
        <div className="space-y-4">
          {hasConversation && (
            <div role="radiogroup" aria-label={t('派发方式')} className="grid gap-2 sm:grid-cols-2">
              <ChoiceCard checked={arrange} disabled={!canArrange} onSelect={() => setRoute('arrange')}
                title={t('交给当前对话安排')} badge={t('推荐')}
                detail={canArrange ? t('当前对话结合上下文，为每个执行方写好各自的任务说明再派发。')
                  : t('这个连接还没允许 Agent 自主派发。在派发设置中打开后，才能交给当前对话安排。')} />
              <ChoiceCard checked={!arrange} onSelect={() => setRoute('direct')}
                title={t('直接派发')} detail={t('任务原文原样发给每个执行方，并附上各自的身份和分工提示。')} />
            </div>
          )}
          {hasConversation && !coordinatorAllowed && (
            <button type="button" className="text-ui-sm text-qn-muted underline-offset-2 hover:text-qn-text hover:underline"
              onClick={() => { onClose(); openSettings('delegation') }}>{t('打开派发设置')}</button>
          )}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={promptId} className="text-ui-md font-medium text-qn-text">{t('任务')}</label>
              {!arrange && (
                <button type="button" className="qn-button-subtle inline-flex min-h-7 items-center gap-1.5 px-2.5 py-1 text-ui-sm disabled:opacity-40"
                  disabled={busy || !!prompt.trim()} onClick={insertTemplate}>
                  <FileText size={14} aria-hidden />
                  {t('插入模板')}
                </button>
              )}
            </div>
            <textarea
              id={promptId}
              ref={promptInput}
              aria-describedby={`${promptId}-hint`}
              className="qn-input qn-scroll block w-full resize-y leading-6 placeholder:text-qn-muted"
              rows={arrange ? 5 : 8}
              value={prompt}
              maxLength={32000}
              autoFocus
              placeholder={arrange ? t('说说要做什么、谁负责哪部分。当前对话会补全背景，为每个执行方写任务说明。') : [
                t('任务示例：新增订单导出功能'),
                '',
                t('分工'),
                t('- 10.90：实现导出接口'),
                t('- 本机：添加导出按钮并联调'),
                '',
                t('验收人：发起人'),
                t('验收标准：按筛选条件导出，文件可打开'),
              ].join('\n')}
              onChange={(event) => setPrompt(event.target.value)}
              onKeyDown={(event) => {
                // 完全访问必须点按钮确认，两种派发方式都不接受快捷键提交。
                if (!fullAccess && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault()
                  void submit()
                }
              }}
            />
            <p id={`${promptId}-hint`} className="text-ui-sm text-qn-muted">
              {arrange ? t('当前对话结合上下文，为每个执行方写好各自的任务说明再派发。')
                : t('执行方看不到当前对话。每个执行方都会收到同一份正文，并被提示只做分给自己的部分。')}
            </p>
          </div>

          <section className="space-y-1.5">
            <div className="flex items-center gap-2">
              <span className="text-ui-md font-medium text-qn-text">{t('交给')}</span>
              <span className="text-ui-sm text-qn-muted">{t('可多选，最多 {count} 个', { count: MAX_DISPATCH_WORKERS })}</span>
              <span className="flex-1" />
              <IconButton size="sm" label={t('刷新执行方')} onClick={() => setReload((value) => value + 1)} disabled={!candidates && !loadError}>
                <RefreshCw size={13} />
              </IconButton>
            </div>
            {loadError && <ErrorNote message={loadError} onRetry={() => setReload((value) => value + 1)} />}
            {!candidates && !loadError && <div className="py-4"><Spinner label={t('正在查找执行方和项目镜像…')} /></div>}
            {candidates && candidates.length === 0 && (
              <div className="rounded-lg bg-qn-panel px-4 py-3 text-ui">
                <p className="text-qn-muted">{t('还没有可以接任务的连接。')}</p>
              </div>
            )}
            {candidates && candidates.length > 0 && (
              <div className="grid gap-2 sm:grid-cols-2">
                {choices.map((candidate) => (
                  <CandidateCard key={candidate.targetId} candidate={candidate} picks={picks} accessModes={accessModes}
                    models={pickModels}
                    onModel={(pick, value) => setPickModels((current) => ({ ...current, [pickKey(pick)]: value }))}
                    onToggleCard={(available) => setPicks((current) => toggleCandidate(current, candidate.targetId, available))}
                    directory={directories[candidate.targetId] ?? ''}
                    onDirectory={(path) => {
                      setDirectories((current) => ({ ...current, [candidate.targetId]: path }))
                      if (!path && !candidates.find((item) => item.targetId === candidate.targetId)?.mirror) {
                        setPicks((current) => current.filter((pick) => pick.targetId !== candidate.targetId))
                      }
                    }}
                    onAccess={(pick, access) => setAccessModes((current) => ({ ...current, [pickKey(pick)]: access }))}
                    onToggle={(pick) => setPicks((current) => togglePick(current, pick))} />
                ))}
              </div>
            )}
          </section>

          <section className="space-y-1.5">
            <span className="text-ui-md font-medium text-qn-text">{t('方式')}</span>
            <div role="radiogroup" aria-label={t('方式')} className="grid gap-2 sm:grid-cols-2">
              <ChoiceCard checked={effectiveMode === 'worktree'} disabled={!canWorktree} onSelect={() => setMode('worktree')}
                title={t('独立工作区（推荐）')}
                detail={canWorktree ? t('执行方在新分支和独立目录里改，完成后在这里审阅并应用') : t('所选执行方的项目不是 Git 仓库')} />
              <ChoiceCard checked={effectiveMode === 'shared'} onSelect={() => setMode('shared')}
                title={t('直接在项目目录')}
                detail={t('与执行方项目共用目录，适合评审、分析等不改文件的任务')} />
            </div>
          </section>

          {effectiveMode === 'worktree' && (
            <section className="rounded-lg bg-qn-panel px-3 py-2 text-ui-sm">
              <button type="button" className="flex w-full items-center gap-2 text-left" aria-expanded={advanced} onClick={() => setAdvanced((value) => !value)}>
                {advanced ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                <GitBranch size={14} className="text-qn-muted" aria-hidden />
                <span className="text-qn-text">{t('基线')}</span>
                <span className="min-w-0 flex-1 truncate text-qn-muted">
                  {base.trim() ? base.trim()
                    : head ? t('自动 · 当前提交 {sha}{branch}', { sha: shortSha(head.sha), branch: head.branch ? ` (${head.branch})` : '' })
                      : t('自动 · 当前提交')}
                </span>
              </button>
              {!base.trim() && missingBase.length > 0 && (
                <p className="mt-1.5 pl-6 text-qn-muted">
                  {t('{names} 还没有这个提交，派发时会自动传过去', { names: missingBase.map((item) => item.name).join('、') })}
                </p>
              )}
              {advanced && (
                <label className="mt-2 block space-y-1 pl-6">
                  <span className="text-qn-muted">{t('改用其他分支或提交（双方仓库都要有）')}</span>
                  <input className="qn-input w-full font-mono" value={base} maxLength={250} placeholder="HEAD"
                    onChange={(event) => setBase(event.target.value)} />
                </label>
              )}
            </section>
          )}

          {fullAccess && <p className="text-ui-sm text-qn-warn">{t('完全访问会关闭执行方的沙箱和工具审批。')}</p>}
          {error && <ErrorNote message={error} onClose={() => setError(null)} />}
        </div>
    </Modal>
  )
}

function CandidateCard({ candidate, picks, directory, accessModes, models, onDirectory, onAccess, onModel, onToggle, onToggleCard }: {
  candidate: DelegationCandidate
  picks: readonly DispatchPick[]
  directory: string
  accessModes: Partial<Record<string, ScheduleAccessMode>>
  /** 交给主控安排时档位按派发设置，不在这里选。 */
  onDirectory: (path: string) => void
  models: Partial<Record<string, PickModel>>
  onAccess: (pick: DispatchPick, access: ScheduleAccessMode) => void
  onModel: (pick: DispatchPick, value: PickModel) => void
  onToggle: (pick: DispatchPick) => void
  /** 点卡片空白处：整张卡选中或取消，参数为可选的 Agent。 */
  onToggleCard: (available: AgentKind[]) => void
}) {
  const target = useTargets((state) => state.targets.find((item) => item.id === candidate.targetId))
  const name = target ? targetDisplayName(target) : candidate.name
  const usable = candidateUsable(candidate)
  const problem = problemLabel(candidate)
  const selected = picks.some((pick) => pick.targetId === candidate.targetId)
  // 目标机上确认没装或没登录的 Agent 不让选，免得派发后才失败。
  const statuses = useCodex((state) => state.agents[candidate.targetId])
  const available = candidate.agents.map(({ agent }) => agent).filter((agent) => statuses?.[agent]?.state !== 'unavailable')
  const clickable = usable && (selected || available.length > 0)
  // 卡片空白处可整张点选；内部的选择框、按钮自行处理点击。Select 弹层经 portal 渲染，React 事件仍会冒泡到这里，按 DOM 包含关系排除。
  const onCardClick = (event: MouseEvent<HTMLDivElement>) => {
    const node = event.target as HTMLElement
    if (!clickable || !event.currentTarget.contains(node) || node.closest('button, input, select, textarea, a, [role="combobox"], [role="listbox"]')) return
    onToggleCard(available)
  }
  // 选中用中性填充加对勾表达，不用强调色描边（桌面 UI 规范：无边框优先、品牌色只标当前上下文）。
  return (
    <div onClick={onCardClick} className={cn('rounded-xl px-3 py-2.5 transition-colors',
      selected ? 'bg-qn-segment-track' : 'bg-qn-segment-track/45', clickable && !selected && 'hover:bg-qn-segment-track/75', !usable && 'opacity-60')}>
      <div className="flex min-w-0 items-center gap-2">
        <StatusDot className={candidate.ready ? 'bg-qn-ok' : 'bg-qn-dim'} title={candidate.ready ? t('已连接') : t('未连接')} />
        <span className={cn('min-w-0 truncate text-qn-text', selected ? 'font-semibold' : 'font-medium')}>{name}</span>
        {candidate.self && <span className="shrink-0 text-ui-xs text-qn-muted">{t('当前连接')}</span>}
        <span className="flex-1" />
        {selected && (
          <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-qn-segment-thumb text-qn-segment-text" aria-label={t('已选')}>
            <Check size={11} strokeWidth={3} aria-hidden />
          </span>
        )}
      </div>
      <div className="mt-1 flex min-w-0 items-center gap-1.5 text-ui-sm text-qn-muted">
        <FolderGit2 size={13} className="shrink-0" aria-hidden />
        {candidate.mirror ? (
          <span className="min-w-0 truncate" data-qn-tip={candidate.mirror.path}>
            {candidate.mirror.match === 'same' ? t('同一项目目录') : t('镜像 · {name}', { name: candidate.mirror.projectName })}
          </span>
        ) : <span className="min-w-0 truncate">{problem ?? t('没有找到同一仓库的受信任项目')}</span>}
      </div>
      {candidate.projects && candidate.projects.length > 0 && (
        <Select className="mt-2 w-full" aria-label={t('执行项目')} value={directory || '__auto'}
          options={[{ value: '__auto', label: t('自动匹配项目') }, ...candidate.projects.map(({ name, path }) => ({ value: path, label: name }))]}
          onValueChange={(value) => onDirectory(value === '__auto' ? '' : value)} />
      )}
      {problem && candidate.mirror && <p className="mt-1 text-ui-sm text-qn-warn">{problem}</p>}
      {candidate.agents.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {candidate.agents.map(({ agent }) => {
            const pick = { targetId: candidate.targetId, agent }
            const on = picks.some((item) => pickKey(item) === pickKey(pick))
            const status = statuses?.[agent]
            const missing = status?.state === 'unavailable'
            return (
              <button key={agent} type="button" aria-pressed={on} disabled={!usable || (missing && !on)}
                data-qn-tip={missing ? status.detail ?? t('未找到 {agent}', { agent: agentLabel(agent) }) : undefined}
                onClick={() => onToggle(pick)}
                className={cn('inline-flex min-h-7 items-center gap-1.5 rounded-lg px-2.5 py-1 text-ui-sm outline-none transition-colors focus-visible:ring-1 focus-visible:ring-qn-outline-hover disabled:cursor-not-allowed',
                  on ? 'bg-qn-segment-thumb font-semibold text-qn-segment-text'
                    : 'text-qn-muted enabled:hover:bg-qn-hover enabled:hover:text-qn-text disabled:opacity-60')}>
                <AgentIcon agent={agent} size={12} />
                <span>{agentLabel(agent)}</span>
                {missing && <span className="text-ui-xs font-normal text-qn-dim">{t('不可用')}</span>}
                {on && <Check size={12} strokeWidth={2.5} aria-hidden />}
              </button>
            )
          })}
        </div>
      )}
      {picks.filter((pick) => pick.targetId === candidate.targetId).map((pick) => {
        const access = pickAccess(pick.agent, accessModes[pickKey(pick)] ?? candidate.agents.find(({ agent }) => agent === pick.agent)?.access) ?? 'default'
        return (
          <div key={pickKey(pick)} className="mt-2 space-y-1.5">
            <PickModelRow pick={pick} value={models[pickKey(pick)] ?? NO_MODEL} onChange={(value) => onModel(pick, value)} />
            {delegationAccessModes(pick.agent).length > 0 && (
              <div className="flex min-w-0 items-center gap-2">
                <span className="flex shrink-0 items-center gap-1 text-ui-sm text-qn-muted"><AgentIcon agent={pick.agent} size={11} />{t('访问')}</span>
                <Select className="min-w-0 flex-1" aria-label={t('{agent} 的访问档位', { agent: agentLabel(pick.agent) })}
                  value={access}
                  options={delegationAccessModes(pick.agent).map((mode) => ({ value: mode, label: accessLabels[mode] }))}
                  onValueChange={(mode) => onAccess(pick, mode as ScheduleAccessMode)} />
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

/** 执行方的模型与推理强度；模型表沿用定时任务的缓存与按需加载。 */
function PickModelRow({ pick, value, onChange }: { pick: DispatchPick; value: PickModel; onChange: (value: PickModel) => void }) {
  const { models, loading } = useScheduleModels(pick.targetId, pick.agent)
  const options = modelOptionsFor(models, value.model || null)
  const selected = models.find((item) => item.model === value.model)
  // 未选模型时按默认模型列出档位，选了档位再把默认模型一并带上，免得只想调强度还得先选模型。
  const fallback = models.find((item) => item.isDefault)
  const efforts = (selected ?? (value.model ? undefined : fallback))?.efforts ?? []
  const name = agentLabel(pick.agent)
  return (
    <div className="flex min-w-0 items-center gap-2">
      <AgentIcon agent={pick.agent} size={11} className="shrink-0" />
      <Select className="min-w-0 flex-[3]" aria-label={t('{agent} 的模型', { agent: name })} value={value.model}
        placeholder={loading ? t('正在加载模型…') : t('跟随 Agent 配置')}
        disabled={!options.length && !value.model}
        options={[
          { value: '', label: t('跟随 Agent 配置') },
          ...options.map((item) => ({
            value: item.model,
            label: <span className="block truncate">{t(item.displayName)}</span>,
            description: localizeModelDescription(item.description),
          })),
          ...(value.model && !selected ? [{ value: value.model, label: <span className="block truncate">{value.model}</span> }] : []),
        ]}
        onValueChange={(model) => onChange({ model, effort: '' })} />
      <Select className="min-w-0 flex-[2]" aria-label={t('{agent} 的推理强度', { agent: name })} value={value.effort}
        placeholder={t('跟随模型默认')} disabled={!efforts.length}
        options={[
          { value: '', label: t('跟随模型默认') },
          ...efforts.map((item) => ({ value: item.value, label: effortLabel(item.value), description: effortHint(item.value, item.description) })),
        ]}
        onValueChange={(effort) => onChange({ model: value.model || (effort ? fallback?.model ?? '' : ''), effort })} />
    </div>
  )
}

function ChoiceCard({ checked, disabled, onSelect, title, detail, badge }: {
  checked: boolean
  disabled?: boolean
  onSelect: () => void
  title: string
  detail: string
  badge?: string
}) {
  return (
    <button type="button" role="radio" aria-checked={checked} disabled={disabled} onClick={onSelect}
      className={cn('rounded-xl px-3 py-2 text-left outline-none transition-colors focus-visible:ring-1 focus-visible:ring-qn-outline-hover disabled:cursor-not-allowed disabled:opacity-60',
        checked ? 'bg-qn-segment-track' : 'bg-qn-segment-track/45 enabled:hover:bg-qn-segment-track/75')}>
      <span className={cn('flex items-center gap-2 text-ui text-qn-text', checked && 'font-semibold')}>
        <span className={cn('flex size-3.5 shrink-0 items-center justify-center rounded-full border',
          checked ? 'border-qn-text bg-qn-text text-qn-elevated' : 'border-qn-outline')} aria-hidden>
          {checked && <Check size={9} strokeWidth={3.5} />}
        </span>
        {title}
        {badge && <span className="rounded-md bg-qn-segment-thumb px-1.5 text-ui-xs font-normal text-qn-segment-text">{badge}</span>}
      </span>
      <span className="mt-0.5 block pl-5.5 text-ui-sm text-qn-muted">{detail}</span>
    </button>
  )
}
