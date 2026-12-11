// 派发对话框（T55 §12.3）：写任务、点选执行方卡片、选方式与基线，派发后立即关闭，进度在托盘和侧栏显示。
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, FileText, FolderGit2, GitBranch, RefreshCw, Send } from 'lucide-react'
import { projectPathKey, t } from '@qn/codex-client'
import { scheduleAccessModes, type ScheduleAccessMode } from '@qn/protocol'
import type { DelegationCandidate } from '../../../../shared/backendApi'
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
import { projectListOf, useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { accessLabels } from '../schedule/scheduleApi'
import {
  candidateUsable, dispatchBlock, dispatchErrorText, dispatchPromptTemplate, pickKey, problemLabel, shortSha, togglePick, worktreeAvailable,
  MAX_DISPATCH_WORKERS, type DispatchPick,
} from './delegationModel'
import { useDelegation, type DispatchRequest } from './delegationStore'

type Mode = 'worktree' | 'shared'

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
  const [mode, setMode] = useState<Mode>('worktree')
  const [advanced, setAdvanced] = useState(false)
  const [base, setBase] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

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
    const access = scheduleAccessModes(pick.agent).length ? accessModes[pickKey(pick)] ?? agent.access : undefined
    return [{ ...pick, cwd: candidate.mirror.path, ...(access ? { access } : {}) }]
  })
  const fullAccess = workers.some(({ access }) => access === 'fullAccess')
  const canWorktree = worktreeAvailable(choices, picks)
  const effectiveMode: Mode = canWorktree ? mode : 'shared'
  const head = pickedCandidates.find((item) => item.base)?.base ?? candidates?.find((item) => item.base)?.base
  const missingBase = pickedCandidates.filter((item) => item.base && !item.base.present)
  const block = dispatchBlock(prompt.trim() === insertedTemplate ? '' : prompt, workers, true)

  const insertTemplate = () => {
    const names = workers.map(({ targetId, agent }) => {
      const target = targets.find((item) => item.id === targetId)
      const name = target ? targetDisplayName(target) : choices.find((item) => item.targetId === targetId)?.name ?? targetId
      return workers.some((worker) => worker.targetId === targetId && worker.agent !== agent)
        ? `${name} · ${agentLabel(agent)}` : name
    })
    const template = dispatchPromptTemplate(names)
    setInsertedTemplate(template)
    setPrompt(template)
    requestAnimationFrame(() => {
      const cursor = template.indexOf('\n')
      promptInput.current?.focus()
      promptInput.current?.setSelectionRange(cursor, cursor)
    })
  }

  const submit = async () => {
    if (block || busy || workers.length !== picks.length) return
    setBusy(true)
    setError(null)
    try {
      const tasks = await start({
        originTargetId: request.targetId,
        originCwd: request.cwd,
        ...(request.threadId ? { originThreadId: request.threadId } : {}),
        ...(request.terminalId ? { originTerminalId: request.terminalId } : {}),
        prompt: prompt.trim(),
        workers,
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
      width="max-w-2xl"
      onClose={() => { if (!busy) onClose() }}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="min-w-0 flex-1 text-ui-sm text-qn-muted">
            {block && (prompt.trim() || picks.length) ? block
              : picks.length > 1 ? t('每个选中的执行方都会收到同一份任务正文') : null}
          </span>
          <button type="button" className="qn-button-subtle" disabled={busy} onClick={onClose}>{t('取消')}</button>
          <button type="button" className="qn-button inline-flex items-center gap-2" disabled={!!block || busy || workers.length !== picks.length} onClick={() => void submit()}>
            {busy ? <Spinner /> : <Send size={14} aria-hidden />}
            {fullAccess ? t('以完全访问派发') : picks.length > 1 ? t('派发给 {count} 个执行方', { count: picks.length }) : t('派发')}
          </button>
        </div>
      }
    >
        <div className="space-y-4">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={promptId} className="text-ui-md font-medium text-qn-text">{t('任务')}</label>
              <button type="button" className="qn-button-subtle inline-flex min-h-7 items-center gap-1.5 px-2.5 py-1 text-ui-sm disabled:opacity-40"
                disabled={busy || !!prompt.trim()} onClick={insertTemplate}>
                <FileText size={14} aria-hidden />
                {t('插入模板')}
              </button>
            </div>
            <textarea
              id={promptId}
              ref={promptInput}
              aria-describedby={`${promptId}-hint`}
              className="qn-input qn-scroll block w-full resize-y leading-6 placeholder:text-qn-muted"
              rows={8}
              value={prompt}
              maxLength={32000}
              autoFocus
              placeholder={[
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
                if (!fullAccess && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault()
                  void submit()
                }
              }}
            />
            <p id={`${promptId}-hint`} className="text-ui-sm text-qn-muted">{t('执行方看不到当前对话，请补充必要背景。')}</p>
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
              <ModeOption checked={effectiveMode === 'worktree'} disabled={!canWorktree} onSelect={() => setMode('worktree')}
                title={t('独立工作区（推荐）')}
                detail={canWorktree ? t('执行方在新分支和独立目录里改，完成后在这里审阅并应用') : t('所选执行方的项目不是 Git 仓库')} />
              <ModeOption checked={effectiveMode === 'shared'} onSelect={() => setMode('shared')}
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

function CandidateCard({ candidate, picks, directory, accessModes, onDirectory, onAccess, onToggle }: {
  candidate: DelegationCandidate
  picks: readonly DispatchPick[]
  directory: string
  accessModes: Partial<Record<string, ScheduleAccessMode>>
  onDirectory: (path: string) => void
  onAccess: (pick: DispatchPick, access: ScheduleAccessMode) => void
  onToggle: (pick: DispatchPick) => void
}) {
  const target = useTargets((state) => state.targets.find((item) => item.id === candidate.targetId))
  const name = target ? targetDisplayName(target) : candidate.name
  const usable = candidateUsable(candidate)
  const problem = problemLabel(candidate)
  const selected = picks.some((pick) => pick.targetId === candidate.targetId)
  // 目标机上确认没装或没登录的 Agent 不让选，免得派发后才失败。
  const statuses = useCodex((state) => state.agents[candidate.targetId])
  return (
    <div className={cn('rounded-lg border px-3 py-2.5 transition-colors',
      selected ? 'border-qn-accent/60 bg-qn-accent/6' : 'border-qn-card-divider', !usable && 'opacity-70')}>
      <div className="flex min-w-0 items-center gap-2">
        <StatusDot className={candidate.ready ? 'bg-qn-ok' : 'bg-qn-dim'} title={candidate.ready ? t('已连接') : t('未连接')} />
        <span className="min-w-0 truncate font-medium text-qn-text">{name}</span>
        {candidate.self && <span className="shrink-0 text-ui-xs text-qn-muted">{t('当前连接')}</span>}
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
        <div className="mt-2 flex flex-wrap gap-1.5">
          {candidate.agents.map(({ agent, access }) => {
            const pick = { targetId: candidate.targetId, agent }
            const on = picks.some((item) => pickKey(item) === pickKey(pick))
            const status = statuses?.[agent]
            const missing = status?.state === 'unavailable'
            return (
              <button key={agent} type="button" aria-pressed={on} disabled={!usable || (missing && !on)}
                data-qn-tip={missing ? status.detail ?? t('未找到 {agent}', { agent: agentLabel(agent) }) : undefined}
                onClick={() => onToggle(pick)}
                className={cn('inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-ui-sm outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover disabled:cursor-not-allowed',
                  on ? 'border-qn-accent bg-qn-accent/12 text-qn-text' : 'border-qn-outline text-qn-muted hover:bg-qn-hover hover:text-qn-text')}>
                <AgentIcon agent={agent} size={12} />
                <span>{agentLabel(agent)}</span>
                {missing
                  ? <span className="text-ui-xs text-qn-dim">{t('不可用')}</span>
                  : scheduleAccessModes(agent).length > 0 && <span className={cn('text-ui-xs', (accessModes[pickKey(pick)] ?? access) === 'fullAccess' ? 'text-qn-warn' : 'text-qn-dim')}>{accessLabels[accessModes[pickKey(pick)] ?? access]}</span>}
              </button>
            )
          })}
        </div>
      )}
      {picks.filter((pick) => pick.targetId === candidate.targetId && scheduleAccessModes(pick.agent).length).map((pick) => (
        <Select key={pickKey(pick)} className="mt-2 w-full" aria-label={t('{agent} 的访问档位', { agent: agentLabel(pick.agent) })}
          value={accessModes[pickKey(pick)] ?? candidate.agents.find(({ agent }) => agent === pick.agent)?.access ?? 'default'}
          options={scheduleAccessModes(pick.agent).map((mode) => ({ value: mode, label: accessLabels[mode] }))}
          onValueChange={(mode) => onAccess(pick, mode as ScheduleAccessMode)} />
      ))}
    </div>
  )
}

function ModeOption({ checked, disabled, onSelect, title, detail }: {
  checked: boolean
  disabled?: boolean
  onSelect: () => void
  title: string
  detail: string
}) {
  return (
    <button type="button" role="radio" aria-checked={checked} disabled={disabled} onClick={onSelect}
      className={cn('rounded-lg border px-3 py-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover disabled:cursor-not-allowed disabled:opacity-60',
        checked ? 'border-qn-accent/60 bg-qn-accent/6' : 'border-qn-card-divider hover:bg-qn-hover')}>
      <span className="flex items-center gap-2 text-ui text-qn-text">
        <span className={cn('size-3 shrink-0 rounded-full border', checked ? 'border-[4px] border-qn-accent' : 'border-qn-outline')} aria-hidden />
        {title}
      </span>
      <span className="mt-0.5 block pl-5 text-ui-sm text-qn-muted">{detail}</span>
    </button>
  )
}
