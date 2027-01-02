import { Select } from '../../components/primitives'
import { PullBadge } from './PullBadge'
import { LandedBadge } from './LandedBadge'
import { GitBranch, Plus, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { projectPathKey, t } from '@qn/codex-client'
import type { ManagedGitWorktree, WorktreeCleanupCheck } from '@qn/protocol'
import type { Project } from '../../../../shared/backendApi'
import { Checkbox, ErrorNote, Modal, Spinner } from '../../components/ui'
import { BackendCallError } from '../../lib/backend'
import { friendlyError } from '../../lib/errors'
import { useProjects } from '../../store/projects'
import { useFiles } from '../files/filesStore'
import { loadWorktreeSetup, runWorktreeSetup, type WorktreeSetupTask } from '../run/worktreeSetup'
import { serverCall } from './serverCall'

const unknownMethod = (error: unknown) => error instanceof BackendCallError && (error.code === 'method' || error.code === 'unknown_method')

export function WorktreeDialog({ project, onClose, onNewDraft }: {
  project: Project
  onClose: () => void
  onNewDraft: (worktree: ManagedGitWorktree, name?: string) => Promise<boolean>
}) {
  const [name, setName] = useState('')
  const [base, setBase] = useState('')
  const [target, setTarget] = useState('auto')
  const [branches, setBranches] = useState<{ value: string; label: string }[]>([])
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [unsupported, setUnsupported] = useState(false)
  const [rows, setRows] = useState<ManagedGitWorktree[]>([])
  const [problem, setProblem] = useState<string | null>(null)
  /** check is null when an older server cannot list what would be deleted. */
  const [confirmRemove, setConfirmRemove] = useState<{ id: string; check: WorktreeCleanupCheck | null } | null>(null)
  const [setup, setSetup] = useState<WorktreeSetupTask[]>([])
  const [runSetup, setRunSetup] = useState(true)
  const [setupProblem, setSetupProblem] = useState<string | null>(null)
  const requestId = useRef<string | null>(null)
  const { targetId, path: cwd } = project

  useEffect(() => {
    let current = true
    void serverCall(targetId, 'git.worktree.list', { cwd }).then(({ worktrees }) => {
      if (!current) return
      setRows(worktrees)
      if (project.trusted && worktrees.length) {
        void serverCall(targetId, 'git.branches', { cwd }).then(({ local, remote }) => {
          if (current) setBranches([
            ...local.map(({ name }) => ({ value: 'refs/heads/' + name, label: name })),
            ...remote.map(({ name }) => ({ value: 'refs/remotes/' + name, label: name })),
          ])
        }).catch(() => { /* 比较分支列表不可用时仍可按创建基准查看。 */ })
      }
      // Creating waits for this, so the commands are always shown before they can run.
      if (!project.trusted) return
      return loadWorktreeSetup(targetId, cwd).then((tasks) => { if (current) setSetup(tasks) }, (error: unknown) => {
        if (current) setSetupProblem(friendlyError(error, t('读取运行配置失败')))
      })
    }).catch((error: unknown) => {
      if (!current) return
      if (unknownMethod(error)) {
        setUnsupported(true)
        setProblem(t('目标服务版本过旧，请升级后使用独立工作区'))
      } else setProblem(friendlyError(error, t('读取独立工作区失败')))
    }).finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [targetId, cwd, project.trusted])

  const run = async (fallback: string, action: () => Promise<void>) => {
    setBusy(true)
    setProblem(null)
    try { await action() } catch (error) { setProblem(friendlyError(error, fallback)) } finally { setBusy(false) }
  }

  const start = async (worktree: ManagedGitWorktree, label?: string) => {
    const opened = await onNewDraft(worktree, label)
    if (opened) onClose()
    else setProblem(t('独立工作区已创建，但添加项目失败。可从列表重新打开。'))
    return opened
  }

  const create = () => void run(t('创建独立工作区失败'), async () => {
    const id = requestId.current ??= crypto.randomUUID()
    const worktree = await serverCall(targetId, 'git.worktree.create', { cwd, id, ...(base.trim() ? { base: base.trim() } : {}) })
    requestId.current = null
    setRows((current) => [worktree, ...current.filter((item) => item.id !== id)])
    const opened = await start(worktree, name.trim() || undefined)
    if (opened && runSetup && setup.length > 0) void runWorktreeSetup(targetId, cwd, worktree, setup)
  })

  const askRemove = (worktree: ManagedGitWorktree) => void run(t('清理独立工作区失败'), async () => {
    setConfirmRemove(null)
    const check = await serverCall(targetId, 'git.worktree.cleanupCheck', { cwd, id: worktree.id }).catch((error: unknown) => {
      if (unknownMethod(error)) return null
      throw error
    })
    if (check?.changed) throw new Error(t('独立工作区有未提交的改动或未跟踪的文件，请先提交或处理'))
    setConfirmRemove({ id: worktree.id, check })
  })

  const remove = (worktree: ManagedGitWorktree) => void run(t('清理独立工作区失败'), async () => {
    const root = projectPathKey(worktree.cwd)
    const files = useFiles.getState()
    const tabs = files.tabs.filter((item) => item.targetId === targetId && projectPathKey(item.path).startsWith(`${root}/`))
    if (tabs.some((tab) => tab.dirty || tab.saving)) throw new Error(t('独立工作区有未保存的编辑，请先处理'))
    await serverCall(targetId, 'git.worktree.remove', { cwd, id: worktree.id,
      ...(confirmRemove?.check?.ignoredTotal ? { discardIgnored: confirmRemove.check.confirmation } : {}) })
    const projects = useProjects.getState()
    const saved = projects.byTarget[targetId]?.projects.filter((item) => item.path === worktree.cwd || item.path === worktree.projectCwd) ?? []
    for (const project of saved) await projects.remove(project.id)
    if (tabs.length > 0) files.requestCloseAll(tabs.map(({ id }) => id))
    setConfirmRemove(null)
    setRows((current) => current.filter((item) => item.id !== worktree.id))
  })

  return (
    <Modal title={t('独立工作区')} onClose={() => { if (!busy) onClose() }} width="max-w-xl">
      <p className="mb-3 break-words text-ui-sm text-qn-muted">{project.name} · {cwd}</p>
      <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); if (!busy && !loading && !unsupported) create() }}>
        <label className="block space-y-1 text-ui-md">
          <span>{t('独立工作区名称（选填）')}</span>
            <input className="qn-input" value={name} maxLength={80} disabled={busy || unsupported} onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="block space-y-1 text-ui-md">
          <span>{t('基准分支或提交')}</span>
          <input className="qn-input font-mono" value={base} placeholder="HEAD" maxLength={250} disabled={busy || unsupported}
            onChange={(event) => { requestId.current = null; setBase(event.target.value) }} />
        </label>
        {setup.length > 0 && (
          <div>
            <Checkbox checked={runSetup} onChange={setRunSetup} disabled={busy}>{t('创建后运行初始化命令')}</Checkbox>
            <ul className="mt-1 space-y-0.5 pl-6 font-mono text-ui-sm text-qn-muted">
              {setup.map(({ key, start: task }) => (
                <li className="wrap-anywhere" key={key}>{task.cwd ? `${task.cwd} · ` : ''}{task.target}</li>
              ))}
            </ul>
          </div>
        )}
        {setupProblem && <p className="wrap-anywhere text-ui-sm text-qn-warn">{t('初始化命令不可用：{error}', { error: setupProblem })}</p>}
        <div className="flex justify-end">
          <button className="qn-button inline-flex items-center gap-2" disabled={busy || loading || unsupported} type="submit">
            {busy ? <Spinner /> : <Plus size={14} aria-hidden />}{t('创建并新建对话')}
          </button>
        </div>
      </form>
      {problem && <div className="mt-3"><ErrorNote message={problem} /></div>}
      {loading && <div className="mt-3"><Spinner label={t('正在读取独立工作区…')} /></div>}
      {project.trusted && rows.length > 0 && branches.length > 0 && (
        <div className="mt-4 flex items-center gap-3 text-ui-sm">
          <span className="shrink-0 text-qn-muted">{t('合入目标')}</span>
          <Select aria-label={t('合入目标')} className="min-w-0 flex-1" value={target} onValueChange={setTarget}
            options={[{ value: 'auto', label: t('各工作区的创建分支') }, ...branches]} />
        </div>
      )}
      {rows.length > 0 && (
        <ul className="mt-4 space-y-2">
          {rows.map((worktree) => (
            <li className="rounded-lg bg-qn-panel px-3 py-2" key={worktree.id}>
              <div className="flex flex-wrap items-center gap-2">
                <GitBranch size={14} className="text-qn-muted" aria-hidden />
                <span className="min-w-0 flex-1 wrap-anywhere font-mono text-ui-sm">{worktree.branch}</span>
                {project.trusted && <>
                  <LandedBadge targetId={targetId} cwd={cwd} id={worktree.id} targetRef={target === 'auto' ? undefined : target} />
                  <PullBadge targetId={targetId} cwd={cwd} place="worktree" id={worktree.id} />
                </>}
                <button className="qn-button-subtle" type="button" disabled={busy} onClick={() => void run(t('打开独立工作区失败'), async () => { await start(worktree) })}>
                  {t('新建对话')}
                </button>
                <button className="qn-button-subtle inline-flex items-center gap-1.5" type="button" disabled={busy || worktree.cwd === cwd || worktree.projectCwd === cwd}
                  onClick={() => askRemove(worktree)}>
                  <Trash2 size={14} aria-hidden />{t('清理')}
                </button>
              </div>
              <p className="mt-1 wrap-anywhere text-ui-sm text-qn-muted">{worktree.cwd}</p>
              {confirmRemove?.id === worktree.id && (
                <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
                  <div className="min-w-0 flex-1 text-ui-sm">
                    <p>{t('清理后将移除工作目录，Git 分支和已提交改动会保留。')}</p>
                    {confirmRemove.check && confirmRemove.check.ignoredTotal > 0 && <>
                      <p className="mt-1 text-qn-warn">{t('以下 {count} 项被 Git 忽略的内容会永久删除：', { count: confirmRemove.check.ignoredTotal })}</p>
                      <ul className="mt-1 max-h-32 overflow-y-auto overscroll-contain font-mono text-qn-muted">
                        {confirmRemove.check.ignored.map((file) => <li className="wrap-anywhere" key={file}>{file}</li>)}
                        {confirmRemove.check.ignoredTotal > confirmRemove.check.ignored.length && (
                          <li>{t('另有 {count} 项未列出', { count: confirmRemove.check.ignoredTotal - confirmRemove.check.ignored.length })}</li>
                        )}
                      </ul>
                    </>}
                  </div>
                  <button className="qn-button-subtle" type="button" disabled={busy} onClick={() => setConfirmRemove(null)}>{t('取消')}</button>
                  <button className="qn-button qn-button-danger" type="button" disabled={busy}
                    onClick={() => remove(worktree)}>{t('确认清理')}</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  )
}
