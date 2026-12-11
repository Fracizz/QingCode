// 审阅改动（T55 §12.3）：左侧文件列表、右侧 diff；应用到新分支（默认）或当前工作区、继续修改、交给主控审查、丢弃。
import { useEffect, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { Bot, CircleCheck, GitBranch, GitMerge, MessageSquarePlus, MessageSquareText, Send, SquareArrowOutUpRight, Trash2, TriangleAlert, X } from 'lucide-react'
import { isTerminalDelegationStatus } from '@qn/protocol'
import { t } from '@qn/codex-client'
import type { DelegatedTask, DelegationApplyMode, DelegationApplyResult, DelegationReview } from '../../../../shared/backendApi'
import { AgentIcon } from '../../components/AgentIcon'
import { targetDisplayName } from '../../components/targetName'
import { EmptyState, ErrorNote, Modal, Spinner } from '../../components/ui'
import { agentLabel } from '../../lib/agents'
import { BackendCallError, call } from '../../lib/backend'
import { cn } from '../../lib/cn'
import { friendlyError } from '../../lib/errors'
import { useCodex } from '../../store/codex'
import { projectListOf, useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { DiffView } from '../files/DiffView'
import {
  canApply, canCleanup, dispatchErrorText, fileStatusMark, groupLeftovers, groupOf, MAX_REVIEW_NOTES, reviewNotesMessage, shortSha, statusLabel,
  taskActivity, type ReviewNote,
} from './delegationModel'
import { openWorkerThread, useDelegation } from './delegationStore'
import { DelegationStatusIcon } from './DelegationStatusIcon'

type Load = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; review: DelegationReview }
type Confirm = 'current' | 'worker' | 'discard' | 'others' | null

const NO_NOTES: ReviewNote[] = []

const markTone: Record<string, string> = { A: 'text-qn-ok', M: 'text-qn-accent', D: 'text-qn-danger', R: 'text-qn-warn' }

export function ReviewDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const [currentId, setCurrentId] = useState(id)
  const task = useDelegation((state) => state.tasks[currentId])
  const group = useDelegation(useShallow((state) => task ? groupOf(Object.values(state.tasks), task) : []))
  if (!task) return null
  return (
    <Modal title={t('审阅改动')} width="max-w-6xl" className="h-[min(680px,calc(100vh-80px))]" bodyClassName="flex min-h-0 flex-col px-0 pb-0 pt-0"
      onClose={onClose}>
      {group.length > 1 && (
        <div role="tablist" aria-label={t('同一任务的执行方')} className="flex shrink-0 gap-1 overflow-x-auto border-b border-qn-border px-5 pb-2">
          {group.map((item) => <GroupTab key={item.id} task={item} active={item.id === currentId} onSelect={() => setCurrentId(item.id)} />)}
        </div>
      )}
      <ReviewBody key={task.id} task={task} onClose={onClose} />
    </Modal>
  )
}

function useWorkerName(task: DelegatedTask): string {
  const target = useTargets((state) => state.targets.find((item) => item.id === task.workerTargetId))
  return target ? targetDisplayName(target) : task.workerTargetId
}

function GroupTab({ task, active, onSelect }: { task: DelegatedTask; active: boolean; onSelect: () => void }) {
  const name = useWorkerName(task)
  return (
    <button type="button" role="tab" aria-selected={active} onClick={onSelect}
      className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-ui-sm outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover',
        active ? 'bg-qn-active text-qn-text' : 'text-qn-muted hover:bg-qn-hover hover:text-qn-text')}>
      <DelegationStatusIcon status={task.status} size={12} />
      {name}<span className="text-qn-dim">·</span><AgentIcon agent={task.agent} size={11} />{agentLabel(task.agent)}
      {task.changes !== undefined && <span className="text-ui-xs text-qn-dim">{task.changes}</span>}
    </button>
  )
}

function ReviewBody({ task, onClose }: { task: DelegatedTask; onClose: () => void }) {
  const name = useWorkerName(task)
  const apply = useDelegation((state) => state.apply)
  const send = useDelegation((state) => state.send)
  const cleanup = useDelegation((state) => state.cleanup)
  const wakeNow = useDelegation((state) => state.wakeNow)
  const notes = useDelegation((state) => state.notes[task.id] ?? NO_NOTES)
  const addNote = useDelegation((state) => state.addNote)
  const removeNote = useDelegation((state) => state.removeNote)
  const clearNotes = useDelegation((state) => state.clearNotes)
  // 采纳一个结果后，同组其余还留着工作区的任务可以一起丢弃。
  const leftovers = useDelegation(useShallow((state) => groupLeftovers(Object.values(state.tasks), task)))
  const [load, setLoad] = useState<Load>({ status: 'loading' })
  const [reload, setReload] = useState(0)
  const [selected, setSelected] = useState(0)
  const [confirm, setConfirm] = useState<Confirm>(null)
  const [asking, setAsking] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<DelegationApplyResult | null>(null)
  const done = isTerminalDelegationStatus(task.status)
  // 失败或中断且没有留下改动时不必去执行方取差异，直接说明原因。
  const emptyEnd = done && task.status !== 'completed' && !task.changes

  useEffect(() => {
    if (!done || !task.worktree || emptyEnd) return
    let alive = true
    setLoad({ status: 'loading' })
    void call('delegation.review', { id: task.id }).then((review) => {
      if (!alive) return
      setLoad({ status: 'ready', review })
      setSelected(0)
    }, (reason: unknown) => {
      if (alive) setLoad({ status: 'error', message: friendlyError(reason, t('读取改动失败')) })
    })
    return () => { alive = false }
    // 每一轮结束后重新读取：继续修改后 turns 会增加。
  }, [task.id, task.turns, done, emptyEnd, task.worktree, reload])

  const run = async (label: string, action: () => Promise<void>) => {
    setBusy(label)
    setError(null)
    try {
      await action()
    } catch (reason) {
      const code = reason instanceof BackendCallError ? reason.code : undefined
      if (code === 'review_changed') setReload((value) => value + 1)
      setError((task.workerBranch && (code === 'apply_failed' || code === 'busy') ? null : dispatchErrorText(code)) ?? friendlyError(reason, label))
    } finally {
      setBusy(null)
    }
  }

  const applyAs = (mode: DelegationApplyMode) => run(t('应用改动失败'), async () => {
    setConfirm(null)
    setResult(await apply(task.id, mode, mode === 'worker' && load.status === 'ready' ? load.review.revision : undefined))
  })

  const files = load.status === 'ready' ? load.review.files : []
  const file = files[selected]
  const totals = useMemo(() => files.reduce((sum, item) => ({ add: sum.add + item.additions, del: sum.del + item.deletions }), { add: 0, del: 0 }), [files])
  const applicable = canApply(task)
  const coordinatorReview = task.initiator !== 'user' && !task.originTerminalId && !!task.originThreadId && !!task.originAgent
  // 批注要发回执行方原对话，工作区也得还在，执行方才能接着改。
  const canResume = done && !!task.threadId && task.applied?.mode !== 'worker'
  const canNote = canResume && !!task.worktree?.path
  const sendNotes = () => run(t('发回失败'), async () => {
    await send(task.id, reviewNotesMessage(notes))
    clearNotes(task.id)
  })
  const discardOthers = () => run(t('丢弃失败'), async () => {
    setConfirm(null)
    const failed: string[] = []
    for (const item of leftovers) if (!await cleanup(item.id)) failed.push(item.id)
    if (failed.length) setError(useDelegation.getState().error ?? t('丢弃失败'))
  })

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-qn-border px-5 py-2 text-ui-sm">
        <span className="flex items-center gap-1.5 text-qn-text">
          <DelegationStatusIcon status={task.status} />
          {name}<span className="text-qn-dim">·</span><AgentIcon agent={task.agent} size={12} />{agentLabel(task.agent)}
          <span className="text-qn-muted">{statusLabel(task.status)}</span>
        </span>
        {task.worktree && (
          <span className="flex min-w-0 items-center gap-1 text-qn-muted">
            <GitBranch size={13} aria-hidden />
            <span className="truncate font-mono">{task.worktree.branch}</span>
            <span className="font-mono text-qn-dim">{t('基于 {sha}', { sha: shortSha(task.worktree.base) })}</span>
          </span>
        )}
        {task.workerBranch && <span className="text-qn-muted">{t('应用到执行机分支 {branch}', { branch: task.workerBranch })}</span>}
        {load.status === 'ready' && (
          <span className="text-qn-muted">
            {t('{count} 个文件', { count: files.length })} <span className="text-qn-ok">+{totals.add}</span> <span className="text-qn-danger">−{totals.del}</span>
          </span>
        )}
        {canNote && load.status === 'ready' && files.length > 0 && (
          <span className="text-ui-xs text-qn-dim">{t('选中差异文字后右键可添加批注')}</span>
        )}
        <span className="flex-1" />
        {task.threadId && (
          <button type="button" className="qn-button-subtle inline-flex items-center gap-1 px-2 py-0.5 text-ui-sm" onClick={() => { onClose(); openWorkerThread(task) }}>
            <SquareArrowOutUpRight size={13} aria-hidden />{t('打开执行方对话')}
          </button>
        )}
      </div>
      <p className="shrink-0 border-b border-qn-border px-5 py-1.5 text-ui-sm text-qn-muted line-clamp-2" data-qn-tip={task.prompt} data-qn-tip-align="start" data-qn-tip-size="compact">{task.prompt}</p>

      <div className="flex min-h-0 flex-1">
        {!done ? (
          <EmptyState className="m-auto">{t('任务结束后才能审阅改动')}</EmptyState>
        ) : emptyEnd ? (
          <EmptyState className="m-auto max-w-lg text-center">{taskActivity(task)}</EmptyState>
        ) : load.status === 'loading' ? (
          <div className="m-auto"><Spinner label={t('正在取回改动…')} /></div>
        ) : load.status === 'error' ? (
          <div className="m-auto w-full max-w-lg p-4"><ErrorNote message={load.message} onRetry={() => setReload((value) => value + 1)} /></div>
        ) : files.length === 0 ? (
          <EmptyState className="m-auto">{t('执行方没有留下改动')}</EmptyState>
        ) : (
          <>
            <ul role="listbox" aria-label={t('改动的文件')} className="qn-scroll w-64 shrink-0 overflow-y-auto border-r border-qn-border py-1">
              {files.map((item, index) => {
                const mark = fileStatusMark(item.status)
                const slash = item.path.lastIndexOf('/')
                return (
                  <li key={`${item.oldPath ?? ''}\u0000${item.path}`}>
                    <button type="button" role="option" aria-selected={index === selected} onClick={() => setSelected(index)}
                      data-qn-tip={item.oldPath ? `${item.oldPath} → ${item.path}` : item.path}
                      className={cn('flex w-full min-w-0 items-center gap-2 px-3 py-1 text-left text-ui-sm outline-none focus-visible:bg-qn-hover',
                        index === selected ? 'bg-qn-active text-qn-text' : 'text-qn-muted hover:bg-qn-hover hover:text-qn-text')}>
                      <span className={cn('w-3 shrink-0 font-mono text-ui-xs font-semibold', markTone[mark])}>{mark}</span>
                      <span className="min-w-0 flex-1 truncate">
                        {item.path.slice(slash + 1)}
                        {slash > 0 && <span className="ml-1.5 text-ui-xs text-qn-dim">{item.path.slice(0, slash)}</span>}
                      </span>
                      {!item.binary && <span className="shrink-0 font-mono text-ui-xs"><span className="text-qn-ok">+{item.additions}</span> <span className="text-qn-danger">−{item.deletions}</span></span>}
                    </button>
                  </li>
                )
              })}
            </ul>
            <div className="flex min-w-0 flex-1 flex-col">
              {file && (file.binary
                ? <EmptyState className="m-auto">{t('二进制文件，不显示内容')}</EmptyState>
                : <DiffView key={file.path} diff={file.diff} status="ready" path={file.path} targetId={task.workerBranch ? task.workerTargetId : task.originTargetId} mode="text"
                    truncated={load.status === 'ready' && load.review.truncated}
                    referencePath={canNote ? file.path : undefined} annotationLineNumbers
                    annotationSubmitLabel={t('加入批注清单')}
                    annotationErrorText={t('批注最多 {count} 条，请先发回执行方', { count: MAX_REVIEW_NOTES })}
                    beginAnnotation={canNote ? (quote) => notes.length >= MAX_REVIEW_NOTES ? null
                      : (comment) => addNote(task.id, { path: file.path, quote, comment }) : undefined} />)}
            </div>
          </>
        )}
      </div>

      <div className="shrink-0 space-y-2 border-t border-qn-border px-5 py-3">
        {error && <ErrorNote message={error} onClose={() => setError(null)} />}
        {result && <ApplyResult result={result} task={task} onDone={onClose} />}
        {notes.length > 0 && (
          <div className="rounded-lg border border-qn-card-divider px-3 py-2 text-ui-sm">
            <div className="flex items-center gap-2">
              <MessageSquareText size={14} className="text-qn-muted" aria-hidden />
              <span className="font-medium text-qn-text">{t('批注 {count} 条', { count: notes.length })}</span>
              <span className="min-w-0 flex-1 truncate text-qn-muted">{t('发回后执行方会在同一个工作区按批注修改')}</span>
              <button type="button" className="qn-button-subtle px-2 py-0.5 text-ui-xs" disabled={!!busy} onClick={() => clearNotes(task.id)}>{t('清空')}</button>
              <button type="button" className="qn-button inline-flex items-center gap-1 px-2 py-0.5 text-ui-xs" disabled={!!busy || !canNote}
                onClick={() => void sendNotes()}>
                <Send size={12} aria-hidden />{t('发回执行方')}
              </button>
            </div>
            <ul className="qn-scroll mt-1.5 max-h-28 space-y-1 overflow-y-auto">
              {notes.map((note) => (
                <li key={note.id} className="flex items-start gap-2">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-mono text-ui-xs text-qn-dim" data-qn-tip={note.quote}>{note.quote.split('\n')[0]}</span>
                    <span className="block whitespace-pre-wrap wrap-anywhere text-qn-text">{note.comment}</span>
                  </span>
                  <button type="button" aria-label={t('删除这条批注')} data-qn-tip={t('删除这条批注')}
                    className="shrink-0 rounded p-0.5 text-qn-muted hover:bg-qn-hover hover:text-qn-text" onClick={() => removeNote(task.id, note.id)}>
                    <X size={12} aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {task.applied && !result && (
          <>
            <p className="flex items-center gap-1.5 text-ui-sm text-qn-muted">
              <CircleCheck size={13} className="text-qn-ok" aria-hidden />
              {task.applied.mode === 'worker'
                ? t('已应用到执行机分支 {branch}', { branch: task.applied.branch ?? '' })
                : task.applied.mode === 'branch'
                  ? t('已应用到分支 {branch}', { branch: task.applied.branch ?? '' })
                  : t('已应用到当前工作区')}
            </p>
            {!!task.workerApplication?.conflicts.length && <p className="text-ui-sm text-qn-warn">{t('有冲突需要手动解决：{files}', {
              files: task.workerApplication.conflicts.join('、'),
            })}</p>}
          </>
        )}
        {(result || task.applied) && leftovers.length > 0 && confirm !== 'others' && (
          <p className="flex flex-wrap items-center gap-2 text-ui-sm text-qn-muted">
            {t('同组还有 {count} 个执行方的工作区。采纳这一个后，可以把其余的一起丢弃。', { count: leftovers.length })}
            <button type="button" className="qn-button-subtle px-2 py-0.5 text-ui-xs text-qn-danger" disabled={!!busy} onClick={() => setConfirm('others')}>
              {t('丢弃其余 {count} 个', { count: leftovers.length })}
            </button>
          </p>
        )}
        {confirm === 'others' && (
          <ConfirmRow danger busy={!!busy} onCancel={() => setConfirm(null)} onConfirm={() => void discardOthers()} action={t('确认丢弃')}
            text={t('将删除同组其余 {count} 个执行方的独立工作区。没提交的改动会先提交到各自的任务分支。', { count: leftovers.length })} />
        )}
        {asking && (
          <form className="flex items-center gap-2" onSubmit={(event) => {
            event.preventDefault()
            if (!text.trim()) return
            void run(t('追问失败'), async () => {
              await send(task.id, text.trim())
              setText('')
              setAsking(false)
            })
          }}>
            <input className="qn-input min-w-0 flex-1" autoFocus value={text} maxLength={32000} placeholder={t('告诉执行方还要改什么，它会在同一个工作区继续')}
              onChange={(event) => setText(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape') setAsking(false) }} />
            <button type="submit" className="qn-button" disabled={!text.trim() || !!busy}>{t('发送')}</button>
          </form>
        )}
        {confirm === 'current' && (
          <ConfirmRow danger={false} busy={!!busy} onCancel={() => setConfirm(null)} onConfirm={() => void applyAs('current')}
            text={t('改动会以三方合并写进 {path} 并加入暂存区。有冲突的文件会留下冲突标记，需要你手动解决。', { path: task.originCwd ?? '' })}
            action={t('确认应用')} />
        )}
        {confirm === 'worker' && (
          <ConfirmRow danger={false} busy={!!busy} onCancel={() => setConfirm(null)} onConfirm={() => void applyAs('worker')}
            text={t('改动会应用到 {name} 的 {branch} 分支并加入暂存区。', { name, branch: task.workerBranch ?? '' })}
            action={t('确认应用')} />
        )}
        {confirm === 'discard' && (
          <ConfirmRow danger busy={!!busy} onCancel={() => setConfirm(null)} text={t('将删除执行方上的独立工作区。没提交的改动会先提交到分支 {branch}，之后可以从分支找回；被忽略的文件（如依赖、构建产物）一并删除。', { branch: task.worktree?.branch ?? '' })}
            action={t('确认丢弃')} onConfirm={() => void run(t('丢弃失败'), async () => {
              setConfirm(null)
              // 失败原因记在全局状态里，这里取出来在对话框内显示。
              if (await cleanup(task.id)) onClose()
              else setError(useDelegation.getState().error ?? t('丢弃失败'))
            })} />
        )}
        <div className="flex flex-wrap items-center gap-2">
          {canCleanup(task) && (
            <button type="button" className="qn-button-subtle inline-flex items-center gap-1.5 text-qn-danger" disabled={!!busy} onClick={() => setConfirm('discard')}>
              <Trash2 size={14} aria-hidden />{t('丢弃')}
            </button>
          )}
          {canResume && (
            <button type="button" className="qn-button-subtle inline-flex items-center gap-1.5" aria-pressed={asking} disabled={!!busy} onClick={() => setAsking((value) => !value)}>
              <MessageSquarePlus size={14} aria-hidden />{t('继续修改')}
            </button>
          )}
          {coordinatorReview && done && (
            <button type="button" className="qn-button-subtle inline-flex items-center gap-1.5" disabled={!!busy}
              onClick={() => void run(t('通知主控失败'), async () => { await wakeNow(task.id); onClose() })}>
              <Bot size={14} aria-hidden />{t('交给主控审查')}
            </button>
          )}
          <span className="flex-1" />
          {busy && <Spinner label={busy === t('应用改动失败') ? t('正在应用…') : undefined} />}
          {applicable && task.workerBranch && !task.applied && !result && load.status === 'ready' && load.review.revision && files.length > 0 && (
            <button type="button" className="qn-button inline-flex items-center gap-1.5" disabled={!!busy} onClick={() => setConfirm('worker')}>
              <GitMerge size={14} aria-hidden />{t('应用到执行机项目')}
            </button>
          )}
          {applicable && !task.workerBranch && files.length > 0 && (
            <>
              <button type="button" className="qn-button-subtle inline-flex items-center gap-1.5" disabled={!!busy} onClick={() => setConfirm('current')}>
                <GitMerge size={14} aria-hidden />{t('应用到当前工作区')}
              </button>
              <button type="button" className="qn-button inline-flex items-center gap-1.5" disabled={!!busy} onClick={() => void applyAs('branch')}>
                <GitBranch size={14} aria-hidden />{t('应用到新分支')}
              </button>
            </>
          )}
          {!applicable && done && task.worktree && files.length > 0 && (
            <span className="text-ui-sm text-qn-muted">{t('这个任务由 Agent 发起，没有记录本机项目目录，请交给主控处理')}</span>
          )}
        </div>
      </div>
    </>
  )
}

function ConfirmRow({ text, action, danger, busy, onCancel, onConfirm }: {
  text: string
  action: string
  danger: boolean
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <div className={cn('flex flex-wrap items-center gap-2 rounded-lg px-3 py-2 text-ui-sm', danger ? 'bg-qn-danger/8' : 'bg-qn-warn/8')}>
      <TriangleAlert size={14} className={danger ? 'text-qn-danger' : 'text-qn-warn'} aria-hidden />
      <p className="min-w-0 flex-1">{text}</p>
      <button type="button" className="qn-button-subtle" disabled={busy} onClick={onCancel}>{t('取消')}</button>
      <button type="button" className={cn('qn-button', danger && 'bg-qn-danger hover:bg-qn-danger')} disabled={busy} onClick={onConfirm}>{action}</button>
    </div>
  )
}

function ApplyResult({ result, task, onDone }: { result: DelegationApplyResult; task: DelegatedTask; onDone: () => void }) {
  const [opening, setOpening] = useState(false)
  const worktree = result.worktree
  const openWorktree = async () => {
    if (!worktree) return
    setOpening(true)
    try {
      // 与「独立工作区」入口一致：把新工作区登记为项目并新建对话。
      const projects = useProjects.getState()
      const cwd = worktree.projectCwd ?? worktree.cwd
      const existing = projectListOf(projects, task.originTargetId).projects.find(({ path }) => path === cwd)
      const source = task.originCwd ? projectListOf(projects, task.originTargetId).projects.find(({ path }) => path === task.originCwd) : undefined
      const saved = await projects.add(task.originTargetId, cwd, existing?.trusted ?? source?.trusted ?? true,
        existing?.name ?? t('{project} · 派发 {id}', { project: source?.name ?? t('项目'), id: task.id.slice(0, 8) }))
      if (!saved) return
      const targets = useTargets.getState()
      if (targets.selectedId !== task.originTargetId) targets.select(task.originTargetId)
      useCodex.getState().setContext(task.originTargetId, cwd)
      useCodex.getState().startDraft()
      projects.setExpanded(saved, true)
      onDone()
    } finally {
      setOpening(false)
    }
  }
  return (
    <div className={cn('flex flex-wrap items-center gap-2 rounded-lg px-3 py-2 text-ui-sm', result.conflicts.length ? 'bg-qn-warn/8' : 'bg-qn-ok/8')}>
      {result.conflicts.length ? <TriangleAlert size={14} className="text-qn-warn" aria-hidden /> : <CircleCheck size={14} className="text-qn-ok" aria-hidden />}
      <p className="min-w-0 flex-1">
        {result.mode === 'worker'
          ? t('已在执行机分支 {branch} 应用 {count} 个文件', { branch: task.workerBranch ?? '', count: result.files })
          : result.mode === 'branch'
          ? t('已在新分支 {branch} 应用 {count} 个文件', { branch: worktree?.branch ?? '', count: result.files })
          : t('已在当前工作区应用 {count} 个文件', { count: result.files })}
        {result.conflicts.length > 0 && <span className="block text-qn-warn">{t('有冲突需要手动解决：{files}', { files: result.conflicts.join('、') })}</span>}
      </p>
      {worktree && (
        <button type="button" className="qn-button-subtle" disabled={opening} onClick={() => void openWorktree()}>{t('在新工作区打开对话')}</button>
      )}
    </div>
  )
}
