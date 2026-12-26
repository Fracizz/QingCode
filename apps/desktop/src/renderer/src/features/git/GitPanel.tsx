import { PullBadge } from '../workspace/PullBadge'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ContextMenu } from 'radix-ui'
import { useShallow } from 'zustand/react/shallow'
import type { GitDiffStat, GitFileStatus } from '@qn/protocol'
import {
  ArrowDown,
  ArrowUp,
  Check,
  CircleAlert,
  ChevronDown,
  ChevronRight,
  Copy,
  Diff,
  Download,
  FileText,
  GitBranch,
  GitCommitHorizontal,
  History,
  List,
  ListTree,
  Minus,
  Plus,
  RotateCcw,
} from 'lucide-react'
import { t } from '@qn/codex-client'
import { ListOption } from '../../components/ListOption'
import { LoadingIcon, RefreshIcon } from '../../components/LoadingIcon'
import { SearchField } from '../../components/SearchField'
import { Badge, Checkbox, EmptyState, ErrorNote, IconButton, Modal, Spinner } from '../../components/ui'
import {
  ContextMenuContent,
  ContextMenuItem,
  PopoverContent,
  PopoverRoot,
  PopoverTrigger,
  SegmentTabsList,
  SegmentTabsTrigger,
  TabsContent,
  TabsRoot,
  Tip,
} from '../../components/primitives'
import { copyText } from '../../lib/clipboard'
import { cn } from '../../lib/cn'
import { openDiff, openFile } from '../workspace/openers'
import { CopyGitRemoteButton } from './CopyGitRemoteButton'
import { GitHistory } from './GitHistory'
import { LineStats } from './LineStats'
import {
  aheadBehindText,
  branchLabel,
  canDiscard,
  discardPrompt,
  filePaths,
  filterBranches,
  gitGroups,
  groupStatusFiles,
  isUntracked,
  joinRepoPath,
  pathsFor,
  remoteCheckoutName,
  repoKey,
  statusInfo,
  statusLetter,
  sumDiffStats,
  validateCommitMessage,
  type GitGroupKey,
  type StatusTone,
} from './gitModel'
import { startGitPolling, useGit } from './gitStore'
import {
  buildGitTree,
  fileLabel,
  flatRows,
  readListView,
  remainingFiles,
  saveListView,
  treeRows,
  type GitListView,
} from './gitTree'

const toneClass: Record<StatusTone, string> = {
  muted: 'text-qn-muted',
  accent: 'text-qn-accent',
  ok: 'text-qn-ok',
  warn: 'text-qn-warn',
  danger: 'text-qn-danger',
}

type FileMenuTarget = { file: GitFileStatus; group: GitGroupKey }

// 大量改动（如未忽略的构建产物）时分批渲染，避免一次挂上万行 DOM 卡死面板。
const GROUP_PAGE = 200

const statsByPath = (list: GitDiffStat[] | undefined): ReadonlyMap<string, GitDiffStat> | null =>
  list ? new Map(list.map((stat) => [stat.path, stat])) : null

export function GitPanel({ targetId, cwd }: { targetId: string; cwd: string }) {
  const key = repoKey(targetId, cwd)
  // 只订阅面板用到的字段：历史分页/提交文件变化不再触发变更列表重渲染。
  const state = useGit(
    useShallow((s) => {
      const repo = s.repos[key]
      return {
        status: repo?.status ?? null,
        branches: repo?.branches ?? null,
        diffStats: repo?.diffStats ?? null,
        loading: repo?.loading ?? false,
        operation: repo?.operation ?? null,
        operationError: repo?.operationError ?? null,
        error: repo?.error ?? null,
        errorCode: repo?.errorCode ?? null,
      }
    }),
  )
  const refresh = useGit((s) => s.refresh)
  const clearError = useGit((s) => s.clearError)
  const stage = useGit((s) => s.stage)
  const unstage = useGit((s) => s.unstage)
  const discard = useGit((s) => s.discard)
  const commit = useGit((s) => s.commit)
  const switchBranch = useGit((s) => s.switchBranch)
  const fetch = useGit((s) => s.fetch)
  const pull = useGit((s) => s.pull)
  const push = useGit((s) => s.push)

  const [branchOpen, setBranchOpen] = useState(false)
  const [branchQuery, setBranchQuery] = useState('')
  const [newBranch, setNewBranch] = useState('')
  const [discardFile, setDiscardFile] = useState<GitFileStatus | null>(null)
  const [menu, setMenu] = useState<FileMenuTarget | null>(null)
  // 列表共用一个菜单。行先记录文件，事件冒泡到触发器后再打开菜单。
  const menuTarget = useRef<FileMenuTarget | null>(null)
  const [visible, setVisible] = useState(true)
  const [tab, setTab] = useState('changes')
  const [view, setView] = useState(readListView)
  // 折叠状态放在面板上，切到历史再回来时保留。键含仓库与分组，互不影响。
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const rootRef = useRef<HTMLDivElement>(null)

  const status = state.status
  const branches = state.branches
  const busy = Boolean(state.operation)
  const error = state.operationError ?? state.error
  const root = status?.root ?? cwd
  const ahead = status?.ahead ?? 0
  const behind = status?.behind ?? 0
  const groups = useMemo(() => groupStatusFiles(status?.files ?? []), [status?.files])
  const stagedStats = useMemo(() => statsByPath(state.diffStats?.staged), [state.diffStats?.staged])
  const unstagedStats = useMemo(() => statsByPath(state.diffStats?.unstaged), [state.diffStats?.unstaged])
  const supportsDiscardUnstaged = status?.supportsDiscardUnstaged === true
  // 切仓或状态刷新后，旧确认框不能沿用在新的修改上。
  const discardFiles = discardFile && groups.unstaged.includes(discardFile) ? [discardFile] : null
  const total = groups.conflicts.length + groups.staged.length + groups.unstaged.length
  const blocked = state.errorCode === 'not_repo' || state.errorCode === 'git_missing'

  useEffect(() => {
    void refresh(targetId, cwd)
  }, [targetId, cwd, refresh])

  // CSS 隐藏（切到其他侧栏页）时也停止轮询，避免后台空转请求。
  useEffect(() => {
    const node = rootRef.current
    if (!node || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      setVisible(entries[0]?.isIntersecting ?? true)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!visible) return
    return startGitPolling(targetId, cwd)
  }, [targetId, cwd, visible])

  // 行组件用 memo，传入的回调必须稳定。
  const openRowDiff = useCallback(
    (file: GitFileStatus, group: GitGroupKey): void => {
      const mode = group === 'conflicts' ? 'worktree' : group
      openDiff({ targetId, cwd, path: joinRepoPath(root, file.path), mode })
    },
    [targetId, cwd, root],
  )
  const stageFile = useCallback(
    (file: GitFileStatus) => void stage(targetId, cwd, filePaths(file, 'unstaged')),
    [stage, targetId, cwd],
  )
  const unstageFile = useCallback(
    (file: GitFileStatus) => void unstage(targetId, cwd, filePaths(file)),
    [unstage, targetId, cwd],
  )
  const selectMenuTarget = useCallback((file: GitFileStatus, group: GitGroupKey) => {
    menuTarget.current = { file, group }
  }, [])

  const toggleDir = useCallback((id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }, [])
  const toggleView = (): void => {
    const next: GitListView = view === 'tree' ? 'flat' : 'tree'
    setView(next)
    saveListView(next)
  }

  const selectBranch = async (name: string, remote: boolean): Promise<void> => {
    const branch = remote ? remoteCheckoutName(name) : name
    if (!branch || busy) return
    setBranchOpen(false)
    await switchBranch(targetId, cwd, branch)
  }

  const createBranch = async (): Promise<void> => {
    const branch = newBranch.trim()
    if (!branch || busy) return
    setBranchOpen(false)
    setNewBranch('')
    await switchBranch(targetId, cwd, branch, true)
  }

  const confirmDiscard = (): void => {
    const files = discardFiles
    if (!files) return
    setDiscardFile(null)
    void discard(targetId, cwd, files.map((file) => file.path), files.some(isUntracked))
  }

  // 弹层关闭时不做过滤，轮询刷新不会为看不见的分支列表付费。
  const localBranches = useMemo(
    () => (branchOpen ? filterBranches(branches?.local ?? [], branchQuery) : []),
    [branchOpen, branches?.local, branchQuery],
  )
  const remoteBranches = useMemo(
    () => (branchOpen ? filterBranches(branches?.remote ?? [], branchQuery) : []),
    [branchOpen, branches?.remote, branchQuery],
  )
  const current = status?.branch ?? branches?.current ?? null

  return (
    <div
      ref={rootRef}
      className="relative flex h-full min-h-0 flex-col text-qn-text"
    >
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-qn-border px-2 py-2">
        <PopoverRoot
          open={branchOpen}
          onOpenChange={(open) => {
            setBranchOpen(open)
            if (!open) {
              setBranchQuery('')
              setNewBranch('')
            }
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              className="flex min-w-0 max-w-[52%] items-center gap-1.5 rounded-lg px-2 py-1 text-ui-sm outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-qn-outline-hover data-[state=open]:bg-qn-hover"
            >
              <GitBranch size={14} className="shrink-0 text-qn-muted" />
              <span className="truncate">{branchLabel(current)}</span>
              <ChevronDown size={13} className="shrink-0 text-qn-dim" />
            </button>
          </PopoverTrigger>
          <PopoverContent className="flex max-h-[min(70vh,480px,var(--radix-popover-content-available-height))] w-80 max-w-[calc(100vw-1rem)] flex-col overflow-hidden p-0" align="start">
            <SearchField
              autoFocus
              className="shrink-0 border-b border-qn-border px-3 py-2"
              label={t('搜索分支')}
              placeholder={t('搜索分支')}
              value={branchQuery}
              onChange={(event) => setBranchQuery(event.target.value)}
            />
            <div className="qn-scroll min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1" role="listbox">
              <div className="px-2.5 py-1 text-ui-xs text-qn-dim">{t('本地分支')}</div>
              {localBranches.length === 0 && (
                <div className="px-2.5 py-1.5 text-ui-sm text-qn-dim">{t('无匹配分支')}</div>
              )}
              {localBranches.map((branch) => (
                <ListOption
                  key={branch.name}
                  selected={branch.name === current}
                  className="gap-2 py-1.5 text-ui-sm"
                  onClick={() => void selectBranch(branch.name, false)}
                >
                  <span className="min-w-0 flex-1 truncate">{branch.name}</span>
                  {branch.name === current && <Check size={13} className="shrink-0 text-qn-brand" />}
                </ListOption>
              ))}
              <div className="mt-1 border-t border-qn-border px-2.5 py-1 text-ui-xs text-qn-dim">{t('远端分支')}</div>
              {remoteBranches.length === 0 && (
                <div className="px-2.5 py-1.5 text-ui-sm text-qn-dim">{t('无匹配分支')}</div>
              )}
              {remoteBranches.map((branch) => (
                <ListOption
                  key={branch.name}
                  selected={false}
                  className="gap-2 py-1.5 text-ui-sm"
                  onClick={() => void selectBranch(branch.name, true)}
                >
                  <span className="min-w-0 flex-1 truncate">{branch.name}</span>
                </ListOption>
              ))}
            </div>
            <div className="shrink-0 border-t border-qn-border p-2">
              <div className="mb-1 text-ui-xs text-qn-dim">{t('新建分支（基于当前 HEAD）')}</div>
              <div className="flex gap-1.5">
                <input
                  className="qn-input h-7 py-0 text-ui-sm"
                  placeholder={t('分支名')}
                  value={newBranch}
                  onChange={(event) => setNewBranch(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void createBranch()
                  }}
                />
                <button
                  type="button"
                  className="qn-button-subtle qn-button-sm shrink-0"
                  disabled={!newBranch.trim() || busy}
                  onClick={() => void createBranch()}
                >
                  {t('新建')}
                </button>
              </div>
            </div>
          </PopoverContent>
        </PopoverRoot>

        {(ahead > 0 || behind > 0) && (
          <Tip label={aheadBehindText(ahead, behind)}>
            <span className="shrink-0 font-mono text-ui-xs text-qn-accent">
              {ahead > 0 && `↑${ahead}`} {behind > 0 && `↓${behind}`}
            </span>
          </Tip>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <CopyGitRemoteButton key={key} targetId={targetId} cwd={cwd} disabled={!status} />
          <IconButton label={t('抓取远端更新（fetch）')} className="h-7 w-7" disabled={busy || !status} onClick={() => void fetch(targetId, cwd)}>
            <Download size={14} />
          </IconButton>
          <IconButton label={ahead || behind ? t('拉取（pull） · {status}', { status: aheadBehindText(ahead, behind) }) : t('拉取（pull）')} className="h-7 w-7" disabled={busy || !status} onClick={() => void pull(targetId, cwd)}>
            <ArrowDown size={14} />
          </IconButton>
          <IconButton label={ahead || behind ? t('推送（push） · {status}', { status: aheadBehindText(ahead, behind) }) : t('推送（push）')} className="h-7 w-7" disabled={busy || !status} onClick={() => void push(targetId, cwd)}>
            <ArrowUp size={14} />
          </IconButton>
          <IconButton label={t('刷新')} className="h-7 w-7" disabled={state.loading} onClick={() => void refresh(targetId, cwd)}>
            <RefreshIcon loading={state.loading} />
          </IconButton>
        </div>
      </div>

      <div className="shrink-0 px-2 pt-2">
        {visible && status && <PullBadge place="git" targetId={targetId} cwd={cwd} />}
        <ErrorNote
          message={error}
          onRetry={() => void refresh(targetId, cwd)}
          onClose={() => clearError(targetId, cwd)}
        />
      </div>

      {blocked ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <EmptyState>
            {state.errorCode === 'git_missing'
              ? t('未找到 git：请在目标机器安装 Git 后点击刷新。')
              : t('当前目录不是 Git 仓库。请切换到仓库内目录，或先在远端初始化仓库。')}
          </EmptyState>
        </div>
      ) : (
        <TabsRoot value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col">
          <div className="mx-2 mb-2 flex shrink-0 items-center gap-1">
            {/* 面板拖到最窄时让出图标的位置，文字不换行。 */}
            <SegmentTabsList aria-label={t('源代码管理')} className="@container min-w-0 flex-1">
              <SegmentTabsTrigger value="changes" className="whitespace-nowrap @max-[13rem]:gap-1 @max-[13rem]:px-0.5">
                <Diff size={13} className="@max-[13rem]:hidden" /> {t('变更')}
                {total > 0 && <Badge tone="accent">{total}</Badge>}
              </SegmentTabsTrigger>
              <SegmentTabsTrigger value="history" className="whitespace-nowrap @max-[13rem]:px-0.5">
                <History size={13} className="@max-[13rem]:hidden" /> {t('历史')}
              </SegmentTabsTrigger>
            </SegmentTabsList>
            {/* 历史页没有排布可切换，保留占位，避免标签宽度随切换跳动。 */}
            <IconButton
              label={view === 'tree' ? t('平铺显示') : t('按目录分组')}
              className={cn('h-7 w-7', tab !== 'changes' && 'invisible')}
              onClick={toggleView}
            >
              {view === 'tree' ? <List size={14} /> : <ListTree size={14} />}
            </IconButton>
          </div>

          <TabsContent value="changes" className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <CommitBox
              targetId={targetId}
              cwd={cwd}
              busy={busy}
              committing={state.operation === 'commit'}
            />

            <ContextMenu.Root modal={false} open={menu !== null} onOpenChange={(open) => setMenu(open ? menuTarget.current : null)}>
              <ContextMenu.Trigger asChild>
                <div
                  className="qn-scroll min-h-0 flex-1 overflow-y-auto py-1"
                  onScroll={menu ? () => setMenu(null) : undefined}
                  onContextMenuCapture={() => { menuTarget.current = null }}
                  onPointerDownCapture={() => { menuTarget.current = null }}
                >
                  {state.loading && !status && <Spinner label={t('读取 Git 状态…')} />}
                  {!state.loading && total === 0 && status && (
                    <EmptyState>{t('工作区干净，没有待提交的改动。')}</EmptyState>
                  )}
                  {gitGroups.map((group) => {
                    const files = groups[group.key]
                    if (files.length === 0) return null
                    return (
                      <FileGroup
                        key={group.key}
                        groupKey={group.key}
                        label={group.label}
                        files={files}
                        stats={group.key === 'staged' ? stagedStats : unstagedStats}
                        view={view}
                        collapsed={collapsed}
                        collapseScope={`${key}\n${group.key}\n`}
                        onToggleDir={toggleDir}
                        busy={busy}
                        onStageAll={() => void stage(targetId, cwd, pathsFor(files, group.key))}
                        onUnstageAll={() => void unstage(targetId, cwd, pathsFor(files))}
                        onOpen={openRowDiff}
                        onStage={stageFile}
                        onUnstage={unstageFile}
                        supportsDiscardUnstaged={supportsDiscardUnstaged}
                        onDiscard={setDiscardFile}
                        onMenu={selectMenuTarget}
                      />
                    )
                  })}
                </div>
              </ContextMenu.Trigger>
              {menu && (
                <ContextMenuContent collisionPadding={8}>
                  <ContextMenuItem icon={<FileText size={13} />} onSelect={() => openFile({ targetId, path: joinRepoPath(root, menu.file.path) })}>
                    {t('打开文件')}
                  </ContextMenuItem>
                  <ContextMenuItem icon={<Copy size={13} />} onSelect={() => void copyText(joinRepoPath(root, menu.file.path))}>
                    {t('复制路径')}
                  </ContextMenuItem>
                  <ContextMenuItem icon={<Diff size={13} />} onSelect={() => openRowDiff(menu.file, menu.group)}>
                    {t('查看差异')}
                  </ContextMenuItem>
                </ContextMenuContent>
              )}
            </ContextMenu.Root>
          </TabsContent>

          <TabsContent value="history" className="min-h-0 flex-1 overflow-hidden">
            <GitHistory targetId={targetId} cwd={cwd} />
          </TabsContent>
        </TabsRoot>
      )}

      {discardFiles && (
        <Modal
          title={t('放弃更改？')}
          description={
            discardFiles.some(isUntracked)
              ? t('未跟踪文件将被删除，且不可恢复')
              : t('此操作不可撤销')
          }
          onClose={() => setDiscardFile(null)}
          footer={
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" onClick={() => setDiscardFile(null)}>
                {t('取消')}
              </button>
              <button
                type="button"
                className="qn-button flex items-center gap-1"
                disabled={busy}
                onClick={confirmDiscard}
              >
                <RotateCcw size={14} /> {t('确认放弃')}
              </button>
            </div>
          }
        >
          <pre className="whitespace-pre-wrap font-mono text-ui-sm leading-5 text-qn-muted">
            {discardPrompt(discardFiles)}
          </pre>
          <div className="mt-3 flex items-center gap-1.5 text-ui-sm text-qn-danger">
            <CircleAlert size={13} /> {t('放弃前请确认没有需要保留的改动')}
          </div>
        </Modal>
      )}
    </div>
  )
}

function CommitBox({
  targetId,
  cwd,
  busy,
  committing,
}: {
  targetId: string
  cwd: string
  busy: boolean
  committing: boolean
}) {
  // 输入状态下沉到独立组件：打字只重渲染输入框，不连带整个文件列表。
  const commit = useGit((s) => s.commit)
  const [message, setMessage] = useState('')
  const [amend, setAmend] = useState(false)
  const check = useMemo(() => validateCommitMessage(message), [message])

  const submit = async (): Promise<void> => {
    if (!check.ok || busy) return
    const ok = await commit(targetId, cwd, message.trim(), amend)
    if (ok) {
      setMessage('')
      setAmend(false)
    }
  }

  return (
    <div className="shrink-0 border-b border-qn-border px-2 py-2">
      <textarea
        className="qn-input min-h-[64px] resize-none text-ui-sm"
        placeholder={amend ? t('提交信息（Ctrl+Enter 提交，修改上次提交）') : t('提交信息（Ctrl+Enter 提交）')}
        value={message}
        disabled={busy}
        onChange={(event) => setMessage(event.target.value)}
        onKeyDown={(event) => {
          if (
            event.key === 'Enter' &&
            (event.ctrlKey || event.metaKey) &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault()
            void submit()
          }
        }}
      />
      <div className="mt-1.5 flex items-center gap-2">
        <Checkbox checked={amend} onChange={setAmend} disabled={busy}>
          {t('修改上次提交')}
        </Checkbox>
        {/* 未填写时按钮已禁用，原因放进悬停提示，避免刚打开面板就显示红色错误。 */}
        <span className="ml-auto inline-flex" data-qn-tip={check.error}>
          <button
            type="button"
            className="qn-button qn-button-sm flex items-center gap-1"
            disabled={!check.ok || busy}
            onClick={() => void submit()}
          >
            {committing ? (
              <LoadingIcon size={13} />
            ) : (
              <GitCommitHorizontal size={13} />
            )}
            {t('提交')}
          </button>
        </span>
      </div>
      {check.warning && <div className="mt-1 text-ui-xs text-qn-warn">{check.warning}</div>}
    </div>
  )
}

type RowHandlers = {
  supportsDiscardUnstaged: boolean
  onOpen: (file: GitFileStatus, group: GitGroupKey) => void
  onStage: (file: GitFileStatus) => void
  onUnstage: (file: GitFileStatus) => void
  onDiscard: (file: GitFileStatus) => void
  onMenu: (file: GitFileStatus, group: GitGroupKey) => void
}

function FileGroup({
  groupKey,
  label,
  files,
  stats,
  view,
  collapsed,
  collapseScope,
  onToggleDir,
  busy,
  onStageAll,
  onUnstageAll,
  ...handlers
}: {
  groupKey: GitGroupKey
  label: string
  files: GitFileStatus[]
  stats: ReadonlyMap<string, GitDiffStat> | null
  view: GitListView
  collapsed: ReadonlySet<string>
  collapseScope: string
  onToggleDir: (id: string) => void
  busy: boolean
  onStageAll: () => void
  onUnstageAll: () => void
} & RowHandlers) {
  const [limit, setLimit] = useState(GROUP_PAGE)
  const tree = useMemo(() => (view === 'tree' ? buildGitTree(files) : null), [view, files])
  const rows = useMemo(
    () => (tree ? treeRows(tree, (path) => collapsed.has(collapseScope + path)) : flatRows(files)),
    [tree, files, collapsed, collapseScope],
  )
  const total = useMemo(() => (stats ? sumDiffStats(files, stats) : null), [files, stats])
  return (
    <section className="mb-1.5">
      <div className="flex items-center gap-1.5 px-2 py-1">
        <span className="text-ui-sm font-medium">{label}</span>
        <Badge>{files.length}</Badge>
        <div className="ml-auto flex items-center gap-1.5">
          <LineStats
            added={total?.added}
            removed={total?.removed}
            tip={total?.missing ? t('{count} 个文件未统计行数', { count: total.missing }) : undefined}
          />
          {groupKey !== 'staged' && (
            <IconButton label={t('全部暂存{group}', { group: label })} className="h-6 w-6" disabled={busy} onClick={onStageAll}>
              <Plus size={13} />
            </IconButton>
          )}
          {groupKey === 'staged' && (
            <IconButton label={t('全部取消暂存')} className="h-6 w-6" disabled={busy} onClick={onUnstageAll}>
              <Minus size={13} />
            </IconButton>
          )}
        </div>
      </div>
      {rows.slice(0, limit).map((row) => {
        if (row.kind === 'dir') {
          const id = collapseScope + row.path
          return (
            <DirRow
              key={`dir:${row.path}`}
              id={id}
              path={row.path}
              name={row.name}
              depth={row.depth}
              collapsed={row.collapsed}
              onToggle={onToggleDir}
            />
          )
        }
        const stat = stats?.get(row.file.path)
        return (
          <FileRow
            key={row.file.path}
            file={row.file}
            name={row.name}
            depth={row.depth}
            added={stat?.added}
            removed={stat?.removed}
            group={groupKey}
            busy={busy}
            {...handlers}
          />
        )
      })}
      {rows.length > limit && (
        <button
          type="button"
          className="mx-2 my-1 flex w-[calc(100%-1rem)] items-center justify-center rounded-lg px-2 py-1 text-ui-sm text-qn-muted hover:bg-qn-hover"
          onClick={() => setLimit((value) => value + GROUP_PAGE * 5)}
        >
          {t('还有 {count} 个文件，继续显示', { count: remainingFiles(rows, limit) })}
        </button>
      )}
    </section>
  )
}

const rowIndent = (depth: number): { paddingLeft: number } => ({ paddingLeft: 8 + depth * 12 })

const DirRow = memo(function DirRow({
  id,
  path,
  name,
  depth,
  collapsed,
  onToggle,
}: {
  id: string
  path: string
  name: string
  depth: number
  collapsed: boolean
  onToggle: (id: string) => void
}) {
  const Chevron = collapsed ? ChevronRight : ChevronDown
  return (
    <button
      type="button"
      className="flex min-h-7 w-full items-center gap-2 rounded-lg py-0.5 pr-2 text-left text-ui-sm text-qn-muted outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
      style={rowIndent(depth)}
      aria-expanded={!collapsed}
      data-qn-tip={path}
      onClick={() => onToggle(id)}
    >
      <span className="flex w-4 shrink-0 justify-center"><Chevron size={13} /></span>
      <span className="min-w-0 flex-1 truncate">{name}</span>
    </button>
  )
})

const FileRow = memo(function FileRow({
  file,
  name,
  depth,
  added,
  removed,
  group,
  supportsDiscardUnstaged,
  busy,
  onOpen,
  onStage,
  onUnstage,
  onDiscard,
  onMenu,
}: {
  file: GitFileStatus
  name: string
  depth: number
  added: number | null | undefined
  removed: number | null | undefined
  group: GitGroupKey
  busy: boolean
} & RowHandlers) {
  const letter = statusLetter(file, group)
  const info = statusInfo(letter)
  return (
    <div
      className="group flex min-h-7 items-center gap-1 rounded-lg py-0.5 pr-2 hover:bg-qn-hover"
      style={rowIndent(depth)}
      onContextMenu={() => onMenu(file, group)}
      onPointerDown={(event) => {
        if (event.pointerType !== 'mouse') onMenu(file, group)
      }}
    >
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
        onClick={() => onOpen(file, group)}
        data-qn-tip={`${fileLabel(file)}\n${t('查看差异')}`}
      >
        <span
          className={cn('w-4 shrink-0 text-center font-mono text-ui-sm', toneClass[info.tone])}
          data-qn-tip={info.label}
        >
          {letter.trim() === '.' ? '·' : letter.trim()}
        </span>
        <span className="min-w-0 flex-1 truncate text-ui-sm">{name}</span>
      </button>
      {/* 行数与操作叠在同一格，悬停时互换，行宽和行高都不变。 */}
      <span className="grid shrink-0 items-center justify-items-end">
        <LineStats added={added} removed={removed} className="pointer-events-none col-start-1 row-start-1 group-hover:opacity-0 group-has-focus-visible:opacity-0" />
        <span className="col-start-1 row-start-1 flex items-center gap-0.5 opacity-0 group-hover:opacity-100 group-has-focus-visible:opacity-100">
          {group !== 'staged' && (
            <IconButton label={t('暂存')} className="h-6 w-6" disabled={busy} onClick={() => onStage(file)}>
              <Plus size={12} />
            </IconButton>
          )}
          {group === 'staged' && (
            <IconButton label={t('取消暂存')} className="h-6 w-6" disabled={busy} onClick={() => onUnstage(file)}>
              <Minus size={12} />
            </IconButton>
          )}
          {canDiscard(file, group, supportsDiscardUnstaged) && (
            <IconButton label={t('放弃更改')} danger className="h-6 w-6" disabled={busy} onClick={() => onDiscard(file)}>
              <RotateCcw size={12} />
            </IconButton>
          )}
        </span>
      </span>
    </div>
  )
})
