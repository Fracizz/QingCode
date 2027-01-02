import { useSyncExternalStore, memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { ChevronDown, ChevronRight, ChevronsDownUp, Copy, Ellipsis, EyeOff, FolderOutput, FolderPlus, FolderTree, GitBranch, ListChecks, Pencil, Pin, PinOff, Server, ShieldCheck, SquarePen, Unplug, Wifi, X } from 'lucide-react'
import { laterAt, threadTools, toolsKey, projectAvatarSlot, projectInitials, projectThreadPreview, projectThreadRevealPages, t } from '@qn/codex-client'
import { useShallow } from 'zustand/react/shallow'
import { ProjectGitRemotesMenu } from '../../features/git/ProjectGitRemotesMenu'
import { RelatedProjectsMenu } from '../../features/handoff/RelatedProjectsMenu'
import { ManageThreadsDialog } from '../../features/thread-management/ManageThreadsDialog'
import { ProjectExtraDirsDialog } from './ProjectExtraDirsDialog'
import { WorktreeDialog } from '../../features/workspace/WorktreeDialog'
import { useSettings } from '../../features/settings/settingsStore'
import { copyText } from '../../lib/clipboard'
import { moveId, type ListPlacement } from '../../lib/listOrder'
import { splitProjectGroups } from '../../lib/projectGroups'
import { sortByRecency } from '../../lib/projectRecency'
import type { Project, Target, TargetState } from '../../../../shared/backendApi'
import { sessionKey } from '../../lib/agents'
import { isTargetActive, targetDotClass, targetStateLabel } from '../../lib/targetStatus'
import { applyThreadPrefs, mergePendingRows, type ThreadPrefs } from '../../lib/threadPrefs'
import { duplicateTitleSuffixes, terminalRowKey, threadKey, type ThreadSummary } from '../../lib/threads'
import { pendingDraftFor, threadListFor, useCodex } from '../../store/codex'
import { mixedProjectsOf, projectListOf, useProjects } from '../../store/projects'
import { useNewChatDraft } from '../../store/draftMarks'
import { useTargets } from '../../store/targets'
import { useThreadPrefs } from '../../store/threadPrefs'
import { useUi, type ThreadListReveal } from '../../store/ui'
import { Collapse } from '../Collapse'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuSub, MenuSubContent, MenuSubTrigger, MenuTrigger } from '../primitives'
import { StatusDot } from '../StatusDot'
import { targetDisplayName } from '../targetName'
import { ErrorNote, IconButton, Spinner } from '../ui'
import type { TargetActions } from './TargetSwitcher'
import { LaunchingTerminalRow, NewChatRow, PendingThreadRow, TerminalPendingThreadRow, ThreadRow } from './ThreadRow'
import { useSidebarSort, type SidebarSortProps } from './useSidebarSort'
import { indexProjectActivity } from './projectActivity'
import { revealRowCentered } from './revealScroll'
import { startConversation } from '../../features/terminal/agentConversation'
import { pendingAgentTerminalTitle, pendingTerminalOrderKey, useAgentTerminals, useUnlistedAgentTerminals, type AgentTerminalEntry } from '../../features/terminal/agentTerminals'
import { isTerminalRunning } from '../../features/terminal/terminalStatus'
import { openDraft, useExpandedTerminalId, useProjectLaunches, useTerminalDockExpanded, useTerminalGroupKey } from '../../features/terminal/dockState'

const noThreads: ThreadSummary[] = []
type ProjectHostActions = Pick<TargetActions, 'onSelect' | 'onConnect' | 'onDisconnect'>

/** 同一主机下的项目沿用自己的手动顺序。 */
/**
 * 最近更新排序下拖动时，先把当前显示顺序写成手动顺序，再移动并切回手动排序，
 * 落点与拖动时看到的位置一致。
 */
function useProjectMove(targetId: string | null, ordered: readonly Project[], recency: ReadonlyMap<string, number> | undefined,
  move: (id: string, anchorId: string, placement: ListPlacement) => void, onManualSort: (() => void) | undefined) {
  const adoptOrder = useProjects((s) => s.adoptOrder)
  if (!recency) return move
  return (id: string, anchorId: string, placement: ListPlacement) => {
    adoptOrder(targetId, ordered.map((project) => project.id))
    move(id, anchorId, placement)
    onManualSort?.()
  }
}

export function ProjectTree({ target, onSelectTarget, onOpenProject, hostActions, recency, onManualSort, hostGuide = false }: {
  target: Target
  onSelectTarget: (id: string) => void
  onOpenProject?: (project: Project) => void
  hostActions?: ProjectHostActions
  /** 上一次应用的项目更新时间；此时拖动会把显示顺序转为手动顺序。 */
  recency?: ReadonlyMap<string, number>
  /** 最近更新排序下拖动后切回手动排序。 */
  onManualSort?: () => void
  /** 按主机分组时缩进项目，并从主机图标下方画参考线。 */
  hostGuide?: boolean
}) {
  const allProjects = useProjects((s) => projectListOf(s, target.id).projects)
  const projects = useMemo(() => allProjects.filter((project) => !project.hidden), [allProjects])
  // 项目组成员显示在项目组下面，只有顶层项目参与排序。
  const { topLevel, membersOf } = useMemo(() => splitProjectGroups(projects), [projects])
  const move = useProjects((s) => s.move)
  const pinned = useProjects((s) => s.pinned)
  const ordered = recency ? sortByRecency(topLevel, recency, pinned) : topLevel
  const sort = useSidebarSort(ordered.map((project) => ({
    id: project.id, group: pinned.includes(project.id) ? 1 : 0,
  })), useProjectMove(target.id, ordered, recency, move, onManualSort))

  return (
    <div className={`qn-project-tree ${projects.length ? 'mb-1 py-1' : 'pb-1'}`} data-host-guide={hostGuide && ordered.length > 0 ? '' : undefined}>
      <ProjectTreeStatus target={target} showHost={!!hostActions} />
      {ordered.map((project, index) => (
        <ProjectBranch key={project.id} project={project} target={target} index={index} sortProps={sort.handle(index)}
          onSelectTarget={onSelectTarget} onOpenProject={onOpenProject} hostActions={hostActions} members={membersOf.get(project.id)} />
      ))}
    </div>
  )
}

/** 按项目显示时，把各主机的可见项目放在同一份可排序列表里。 */
export function MixedProjectTree({ targets, hostActions, recency, onManualSort, onOpenProject }: {
  targets: readonly Target[]
  hostActions: ProjectHostActions
  recency?: ReadonlyMap<string, number>
  onManualSort?: () => void
  onOpenProject?: (project: Project) => void
}) {
  const targetById = new Map(targets.map((target) => [target.id, target]))
  const projects = useProjects(useShallow((state) =>
    mixedProjectsOf(state, [...targetById.keys()]).filter((project) => !project.hidden),
  ))
  const { topLevel, membersOf } = useMemo(() => splitProjectGroups(projects), [projects])
  const move = useProjects((s) => s.moveMixed)
  const pinned = useProjects((s) => s.pinned)
  const ordered = recency ? sortByRecency(topLevel, recency, pinned) : topLevel
  const sort = useSidebarSort(ordered.map((project) => ({
    id: project.id, group: pinned.includes(project.id) ? 1 : 0,
  })), useProjectMove(null, ordered, recency, move, onManualSort))

  return (
    <div className="qn-project-tree pb-1">
      {ordered.map((project, index) => (
        <ProjectBranch key={project.id} project={project} target={targetById.get(project.targetId)!} index={index} sortProps={sort.handle(index)}
          onSelectTarget={hostActions.onSelect} onOpenProject={onOpenProject} hostActions={hostActions} members={membersOf.get(project.id)} />
      ))}
    </div>
  )
}

export function ProjectTreeStatus({ target, showHost = false }: { target: Target; showHost?: boolean }) {
  const targetId = target.id
  const targetName = targetDisplayName(target)
  const { projects, loading, error } = useProjects((s) => projectListOf(s, targetId))
  const hasVisibleProjects = projects.some((project) => !project.hidden)
  const selectedId = useProjects((s) => (s.targetId === targetId ? s.selectedId : null))
  const collapsedIds = useProjects((s) => s.treeByTarget.get(targetId)?.collapsedIds)
  const load = useProjects((s) => s.load)
  const openPicker = useUi((s) => s.openDirectoryPicker)
  const reveal = useUi((s) => s.threadListReveal)

  useEffect(() => {
    // 目标切换和侧栏一起挂载时，使用先发出的项目列表请求。
    if (!useProjects.getState().byTarget[targetId]?.loading) void load(targetId)
  }, [targetId, load])

  useEffect(() => {
    if (reveal?.targetId === targetId && (reveal.projectId !== selectedId || collapsedIds?.includes(reveal.projectId))) {
      useUi.getState().finishThreadListReveal(reveal)
    }
  }, [reveal, targetId, selectedId, collapsedIds])

  return (
    <>
      {loading && !hasVisibleProjects && (
        <div className="space-y-1.5 px-2 py-1">
          {[0, 1].map((key) => (
            <div key={key} className="h-7 animate-pulse rounded-lg bg-qn-panel" />
          ))}
        </div>
      )}
      {!showHost && !loading && projects.length === 0 && !error && (
        <button
          type="button"
          className="flex min-h-8 w-full items-center gap-(--qn-tree-row-inset) rounded-lg px-(--qn-tree-row-inset) text-left font-(family-name:--qn-project-font-family) text-[length:var(--qn-project-detail-font-size)] leading-tight text-qn-muted hover:bg-qn-hover hover:text-qn-text"
          onClick={() => openPicker(targetId)}
        >
          <span aria-hidden className="flex size-(--qn-tree-icon-size) shrink-0 items-center justify-center">
            <FolderPlus className="size-3.75" />
          </span>
          <span>{t('添加项目')}</span>
        </button>
      )}
      {!loading && projects.length > 0 && !hasVisibleProjects && (
        <p className="px-2 py-1 font-(family-name:--qn-project-font-family) text-[length:var(--qn-project-detail-font-size)] leading-tight text-qn-muted">
          {showHost ? t('{name} 的 {count} 个项目均已隐藏', { name: targetName, count: projects.length }) : t('{count} 个项目均已隐藏', { count: projects.length })}
        </p>
      )}
      <ErrorNote message={error} variant="compact" className="mx-1 mt-1" onRetry={() => void load(targetId)} />
    </>
  )
}

const ProjectBranch = memo(function ProjectBranchView({ project, target, index, sortProps, onSelectTarget, onOpenProject, hostActions, members }: {
  project: Project
  target: Target
  index: number
  sortProps?: SidebarSortProps
  onSelectTarget: (id: string) => void
  onOpenProject?: (project: Project) => void
  hostActions?: ProjectHostActions
  /** 项目组的成员，缩进显示在项目组的对话列表下面 */
  members?: readonly Project[]
}) {
  const targetId = target.id
  const targetState = useTargets((s) => s.states[targetId]?.state ?? 'idle')
  const active = useProjects((s) => s.targetId === targetId && s.selectedId === project.id)
  const expanded = useProjects((s) => !s.treeByTarget.get(targetId)?.collapsedIds.includes(project.id))
  const select = useProjects((s) => s.select)
  const setExpanded = useProjects((s) => s.setExpanded)
  const { path: cwd } = project
  const expandedTermId = useExpandedTerminalId(targetId, cwd)
  const terminalGroupKey = useTerminalGroupKey(targetId, cwd)
  const terminalConversation = useAgentTerminals((s) => !!expandedTermId && (
    s.entries[targetId]?.some((entry) => entry.termId === expandedTermId) ||
    Object.values(s.links[targetId] ?? {}).some((link) => link.termId === expandedTermId)
  ))
  // 打开不属于已登记项目的会话（独立工作区等）时，上下文目录不是本项目，选中记录虽保留也不再标为当前。
  const showingProject = useCodex((s) => active && s.currentTargetId === targetId && s.currentCwd === cwd)
  const hasConversation = useCodex((s) => active && s.currentTargetId === targetId && s.currentCwd === cwd
    && Boolean(s.currentThreadId || s.openingThread || terminalGroupKey || pendingDraftFor(s, targetId, cwd))) || terminalConversation
  const list = useCodex((s) => threadListFor(s, targetId, cwd))
  const refreshThreads = useCodex((s) => s.refreshThreads)
  // 未读、侧聊和终端标记由会话行自己订阅，不改变列表的内容和顺序。
  const prefs = useThreadPrefs(useShallow((s) => {
    const value = s.byTarget[targetId]
    if (!value) return undefined
    const { hidden, names, pinned, orderByProject } = value
    return { hidden, names, pinned, orderByProject }
  }))
  const rawThreads = list?.threads ?? noThreads
  const threads = useMemo(() => applyThreadPrefs(rawThreads, prefs, project.id), [rawThreads, prefs, project.id])
  const showsRunning = targetState === 'ready' && (!!hostActions || !expanded)
  const activity = useMemo(() => showsRunning ? indexProjectActivity(targetId, threads) : null, [showsRunning, targetId, threads])
  const chatRunning = useCodex(({ sessions }) => activity?.hasRunningChat(sessions) ?? false)
  // 终端里运行的会话不经对话协议上报状态，按终端状态与会话行的转圈保持一致；尚未进入列表的终端会话同样计入。
  const unlistedTerminals = useUnlistedAgentTerminals(targetId, cwd, rawThreads)
  const terminalRunning = useAgentTerminals((s) => {
    if (!activity) return false
    const running = (termId: string) => isTerminalRunning(s.status[targetId]?.[termId], s.busy[targetId]?.[termId])
    const links = s.links[targetId]
    for (const key in links) {
      if (activity.byKey.has(key) && running(links[key]!.termId)) return true
    }
    return unlistedTerminals.some((entry) => running(entry.termId))
  })
  const hasRunningSessions = chatRunning || terminalRunning
  const reveal = useUi((s) => {
    const request = s.threadListReveal
    return request?.targetId === targetId && request.projectId === project.id ? request : null
  })
  const listId = useId()
  const [worktreesOpen, setWorktreesOpen] = useState(false)
  const projectButtonRef = useRef<HTMLButtonElement>(null)
  const stopRevealScroll = useRef<(() => void) | null>(null)

  useLayoutEffect(() => {
    const button = projectButtonRef.current
    // 最近打开时间异步更新后，重新定位已聚焦的行，搜索结果继续居中。
    if (button && document.activeElement === button) {
      button.scrollIntoView({ block: button.hasAttribute('data-project-revealed') ? 'center' : 'nearest', inline: 'nearest' })
    }
  }, [index])

  useLayoutEffect(() => {
    const button = projectButtonRef.current
    if (!reveal?.focusProject || !active || !expanded || !button) return
    button.focus({ preventScroll: true })
    button.dataset.projectRevealed = ''
    stopRevealScroll.current?.()
    stopRevealScroll.current = revealRowCentered(button)
    useUi.getState().finishThreadListReveal(reveal)
  }, [reveal, active, expanded])

  // 定位请求完成后 reveal 会清空，跟随居中只在卸载时停止。
  useEffect(() => () => stopRevealScroll.current?.(), [])

  useEffect(() => {
    const cached = threadListFor(useCodex.getState(), targetId, cwd)
    // 首次显示已收起的项目也需要读取列表来判断蓝点。
    if (targetState === 'ready' && (expanded || !cached) && !cached?.loading) {
      void refreshThreads({ targetId, cwd }, { navigation: true, quiet: true })
    }
  }, [targetState, expanded, refreshThreads, targetId, cwd])

  const activateProject = () => {
    if (useTargets.getState().selectedId !== targetId || !isTargetActive(targetState)) onSelectTarget(targetId)
    // 打开定时任务记录等会话后，上下文目录可能停在别处（独立工作区等）而项目仍是选中状态：
    // 此时也要切回本项目，否则会话在错误目录下打开，侧栏不标当前行，看起来点了没反应。
    if (!active || !showingProject) void select(project)
  }

  const newDraft = () => {
    // 先切到该项目再进入草稿态：会话在发第一条消息时才创建，不留空会话。
    activateProject()
    startConversation({ targetId, cwd: project.path })
    setExpanded(project, true)
  }

  return (
    <div
      className={`relative${index > 0 ? ' mt-3' : ''}`}
      data-sort-row={project.id}
    >
      <ProjectRow
        members={members}
        projectButtonRef={projectButtonRef}
        project={project}
        targetName={targetDisplayName(target)}
        targetKind={target.kind}
        targetState={targetState}
        active={active}
        highlighted={showingProject && !hasConversation}
        expanded={expanded}
        listId={listId}
        hasRunningSessions={hasRunningSessions}
        onTitleClick={() => {
          if (onOpenProject) {
            onOpenProject(project)
            return
          }
          activateProject()
          setExpanded(project, !expanded)
        }}
        onNewDraft={newDraft}
        onWorktrees={() => setWorktreesOpen(true)}
        onOpenTarget={onSelectTarget}
        sortProps={sortProps}
        hostActions={hostActions}
      />
      {/* 定位时要立即获得完整高度，避免会话行仍被展开动画裁切。 */}
      <Collapse id={listId} open={expanded} animate={!reveal}>
        <ThreadList project={project} active={active} list={list} threads={threads} prefs={prefs} pendingTerminals={unlistedTerminals} groupKey={active ? terminalGroupKey : null}
          reveal={reveal?.focusProject || !expanded ? null : reveal} onActivate={activateProject} onNewDraft={newDraft} />
        {members && members.length > 0 && (
          // 成员同在一台目标机上，不再重复显示主机标签；组内不支持拖动排序。
          <div className="qn-project-group-members mt-1" role="group" aria-label={t('{name} 中的项目', { name: project.name })}>
            {members.map((member, memberIndex) => (
              <ProjectBranch key={member.id} project={member} target={target} index={memberIndex}
                onSelectTarget={onSelectTarget} onOpenProject={onOpenProject} />
            ))}
          </div>
        )}
      </Collapse>
      {worktreesOpen && <WorktreeDialog project={project} onClose={() => setWorktreesOpen(false)} onNewDraft={async (worktree, label) => {
        if (useTargets.getState().selectedId !== targetId) onSelectTarget(targetId)
        const projects = useProjects.getState()
        const cwd = worktree.projectCwd ?? worktree.cwd
        const existing = projectListOf(projects, targetId).projects.find(({ path }) => path === cwd)
        const saved = await projects.add(targetId, cwd, existing?.trusted ?? true,
          label ?? existing?.name ?? t('{project} · 独立工作区 {id}', { project: project.name, id: worktree.id.slice(0, 8) }))
        if (!saved) return false
        openDraft()
        projects.setExpanded(saved, true)
        return true
      }} />}
    </div>
  )
})

function ProjectRow({
  projectButtonRef,
  project,
  members,
  targetName,
  targetKind,
  targetState,
  active,
  highlighted,
  expanded,
  listId,
  hasRunningSessions,
  onTitleClick,
  onNewDraft,
  onWorktrees,
  onOpenTarget,
  sortProps,
  hostActions,
}: {
  projectButtonRef: RefObject<HTMLButtonElement | null>
  project: Project
  /** 项目组的成员项目。 */
  members?: readonly Project[]
  targetName: string
  targetKind: Target['kind']
  targetState: TargetState
  active: boolean
  highlighted: boolean
  expanded: boolean
  listId: string
  hasRunningSessions: boolean
  onTitleClick: () => void
  onNewDraft: () => void
  onWorktrees: () => void
  onOpenTarget: (targetId: string) => void
  sortProps?: SidebarSortProps
  hostActions?: ProjectHostActions
}) {
  const openPicker = useUi((s) => s.openDirectoryPicker)
  const collapseAll = useProjects((s) => s.collapseAll)
  const targetActive = isTargetActive(targetState)
  const runningLabel = t('有运行中的对话')
  const targetLabel = hasRunningSessions ? runningLabel : targetStateLabel[targetState]
  const showRunningDot = !hostActions && hasRunningSessions
  const pinned = useProjects((s) => s.pinned.includes(project.id))
  const togglePin = useProjects((s) => s.togglePin)
  const rename = useProjects((s) => s.rename)
  const setTrusted = useProjects((s) => s.setTrusted)
  const remove = useProjects((s) => s.remove)
  const setHidden = useProjects((s) => s.setHidden)
  const leaveGroup = useProjects((s) => s.leaveGroup)
  const [menuOpen, setMenuOpen] = useState(false)
  const [manageThreadsOpen, setManageThreadsOpen] = useState(false)
  const [extraDirsOpen, setExtraDirsOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(project.name)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!editing) return
    // 等菜单关闭、焦点归还后再聚焦，否则会被 Radix 抢回去。
    const timer = setTimeout(() => inputRef.current?.select(), 0)
    return () => clearTimeout(timer)
  }, [editing])

  const commit = () => {
    setEditing(false)
    void rename(project, draft)
  }

  if (editing) {
    return (
      <div className="flex min-h-(--qn-tree-row-height) items-center gap-(--qn-tree-row-inset) pl-(--qn-tree-row-start) pr-1">
        <ProjectInitial name={project.name} />
        <input
          ref={inputRef}
          value={draft}
          aria-label={t('项目名称')}
          className="qn-input min-h-7 min-w-0 flex-1 px-1.5 py-0 font-(family-name:--qn-project-font-family) text-[length:var(--qn-project-detail-font-size)] leading-tight"
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commit()
            else if (event.key === 'Escape') setEditing(false)
          }}
        />
      </div>
    )
  }

  const shortcut = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    // 子菜单的按键会沿 React 树冒泡上来，那里没有显示这些快捷键，不处理。
    if (!event.currentTarget.contains(event.target as Node)) return
    const key = event.key.toLowerCase()
    const action =
      key === 'p' ? () => togglePin(project.id) : key === 'e' ? () => beginRename() : key === 'c' ? copyPath : null
    if (!action) return
    event.preventDefault()
    setMenuOpen(false)
    action()
  }
  const beginRename = () => {
    setDraft(project.name)
    setEditing(true)
  }
  const copyPath = () => void copyText(project.path)
  const extraDirsItem = (
    <MenuItem
      icon={<FolderPlus size={14} />}
      data-qn-tip={t('让 Agent 同时读写同一主机上的其他目录，并加载其中的技能')}
      onSelect={() => setExtraDirsOpen(true)}
    >
      {project.extraDirs?.length
        ? t('附加目录（{count}）', { count: project.extraDirs.length })
        : t('附加目录…')}
    </MenuItem>
  )

  return (
    <div
      className={`group/project relative flex min-h-(--qn-tree-row-height) items-center rounded-lg pl-(--qn-tree-row-start) font-(family-name:--qn-project-font-family) text-[length:var(--qn-project-font-size)] leading-tight hover:bg-qn-hover has-focus-visible:bg-qn-hover font-medium text-qn-text has-[>button[data-project-revealed]]:bg-qn-nav-selected ${
        highlighted ? 'bg-qn-nav-selected' : ''
      } ${hostActions ? 'gap-1 pr-2' : 'gap-(--qn-tree-row-inset) pr-(--qn-tree-status-inset)'} ${menuOpen ? 'bg-qn-hover' : ''}`}
    >
      <button
        ref={projectButtonRef}
        type="button"
        className="flex min-w-0 flex-1 items-center gap-(--qn-tree-row-inset) self-stretch rounded-md py-px text-left outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
        aria-controls={listId}
        aria-current={active ? 'location' : undefined}
        aria-expanded={expanded}
        aria-keyshortcuts={sortProps ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
        data-qn-tip={project.name}
        onClick={onTitleClick}
        onBlur={(event) => { delete event.currentTarget.dataset.projectRevealed }}
        {...sortProps}
      >
        <ProjectInitial name={project.name} />
        <span className="min-w-0 flex-1 truncate">{project.name}</span>
        {project.group && <FolderTree size={12} className="shrink-0 text-qn-dim" aria-label={t('项目组')} />}
        {showRunningDot && <span className="sr-only">{runningLabel}</span>}
        {pinned && <Pin size={12} className="shrink-0 text-qn-dim" aria-label={t('已置顶')} />}
        <span aria-hidden className="hidden shrink-0 items-center text-qn-muted group-hover/project:flex group-has-focus-visible/project:flex">
          {sortProps && (
            <span className="flex h-7 w-5 items-center justify-center">
              <DragHandleIcon />
            </span>
          )}
          <span className="flex size-5 items-center justify-center">
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
        </span>
      </button>
      {hostActions && (
        <span
          className={`min-h-4.5 max-w-[36%] min-w-0 items-center gap-1.5 font-normal font-(family-name:--qn-sidebar-font-family) text-[length:var(--qn-sidebar-list-detail-font-size)] leading-normal ${highlighted ? 'text-qn-text' : 'text-qn-dim'} ${menuOpen ? 'hidden' : 'flex group-hover/project:hidden group-has-focus-visible/project:hidden'}`}
          data-qn-tip={`${targetName} · ${targetLabel}`}
        >
          {/* 省略样式会裁剪超出文字行高的笔画，使用正常行高保留字母下伸部。 */}
          <span className="truncate">{targetName}</span>
          <StatusDot className={`size-(--qn-sidebar-dot-size) ${hasRunningSessions ? 'bg-qn-accent' : targetDotClass[targetState]}`} title={targetLabel} />
        </span>
      )}
      {/* 默认隐藏按钮但保留 Tab 顺序，焦点从标题移到按钮时不会中断。 */}
      <span className={`flex shrink-0 items-center ${menuOpen ? '' : 'pointer-events-none absolute right-2 opacity-0 group-hover/project:pointer-events-auto group-hover/project:static group-hover/project:opacity-100 group-has-focus-visible/project:pointer-events-auto group-has-focus-visible/project:static group-has-focus-visible/project:opacity-100'}`}>
        <IconButton label={t('在此项目新建对话')} className={hostActions ? 'h-6 w-6' : 'h-7 w-7'} onClick={onNewDraft}>
          <SquarePen size={14} />
        </IconButton>
        <Menu open={menuOpen} onOpenChange={setMenuOpen}>
          <MenuTrigger asChild>
            <button
              type="button"
              aria-label={t('更多操作')}
              className={`flex items-center justify-center rounded-md text-qn-muted outline-none hover:bg-qn-hover hover:text-qn-text focus-visible:ring-1 focus-visible:ring-qn-outline-hover data-[state=open]:text-qn-text ${hostActions ? 'size-6' : 'size-7'}`}
            >
              <Ellipsis size={14} />
            </button>
          </MenuTrigger>
          <MenuContent
            side="right"
            align="start"
            hideWhenDetached
            className="qn-scroll min-w-52 max-w-64 max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto"
            onKeyDown={shortcut}
            onCloseAutoFocus={(event) => {
              if (manageThreadsOpen || extraDirsOpen) event.preventDefault()
            }}
          >
            {!project.trusted && (
              <MenuItem
                icon={<ShieldCheck size={14} />}
                data-qn-tip={t('未信任的项目不能启动运行配置，Agent 只能用默认权限')}
                onSelect={() => void setTrusted(project, true)}
              >
                {t('信任项目')}
              </MenuItem>
            )}
            <MenuItem icon={pinned ? <PinOff size={14} /> : <Pin size={14} />} hint="P" onSelect={() => togglePin(project.id)}>
              {pinned ? t('取消置顶') : t('置顶')}
            </MenuItem>
            <MenuItem icon={<Pencil size={14} />} hint="E" onSelect={beginRename}>
              {t('重命名')}
            </MenuItem>
            <MenuItem icon={<Copy size={14} />} hint="C" onSelect={copyPath}>
              {t('复制路径')}
            </MenuItem>
            <ProjectGitRemotesMenu project={project} members={members ?? []} disabled={targetState !== 'ready'} />
            <RelatedProjectsMenu project={project} onOpenTarget={onOpenTarget} />
            <MenuSeparator />
            <MenuItem icon={<ListChecks size={14} />} onSelect={() => setManageThreadsOpen(true)}>
              {t('批量管理')}
            </MenuItem>
            <MenuItem icon={<GitBranch size={14} />} disabled={targetState !== 'ready' || !project.trusted} onSelect={onWorktrees}>
              {t('独立工作区')}
            </MenuItem>
            {/* 项目组自身只有附加目录可选，直接显示，不为单个操作多套一级。 */}
            {project.group && !project.groupId ? extraDirsItem : (
              <MenuSub>
                <MenuSubTrigger icon={<FolderTree size={14} />}>{t('目录与项目组')}</MenuSubTrigger>
                <MenuSubContent>
                  {extraDirsItem}
                  {!project.group && (
                    <MenuItem
                      icon={<FolderTree size={14} />}
                      data-qn-tip={t('与同一主机上的其他项目放在一起，在同一个对话里处理')}
                      onSelect={() => useUi.getState().requestProjectGroup(project.targetId, project.path)}
                    >
                      {t('创建项目组…')}
                    </MenuItem>
                  )}
                  {project.groupId && (
                    <MenuItem icon={<FolderOutput size={14} />} data-qn-tip={t('项目保留，回到顶层显示')} onSelect={() => void leaveGroup(project)}>
                      {t('移出项目组')}
                    </MenuItem>
                  )}
                </MenuSubContent>
              </MenuSub>
            )}
            {hostActions && (
              <MenuSub>
                <MenuSubTrigger icon={<Server size={14} />}>{t('主机 · {name}', { name: targetName })}</MenuSubTrigger>
                <MenuSubContent>
                  {!targetActive && (
                    <MenuItem icon={<Wifi size={14} />} onSelect={() => hostActions.onConnect(project.targetId)}>
                      {t('连接')}
                    </MenuItem>
                  )}
                  {targetActive && targetKind !== 'local' && (
                    <MenuItem icon={<Unplug size={14} />} onSelect={() => hostActions.onDisconnect(project.targetId)}>
                      {t('断开')}
                    </MenuItem>
                  )}
                  <MenuItem icon={<FolderPlus size={14} />} onSelect={() => openPicker(project.targetId)}>
                    {t('添加项目')}
                  </MenuItem>
                  <MenuItem icon={<ChevronsDownUp size={14} />} onSelect={() => void collapseAll(project.targetId)}>
                    {t('收起全部对话')}
                  </MenuItem>
                </MenuSubContent>
              </MenuSub>
            )}
            <MenuSeparator />
            <MenuItem icon={<EyeOff size={14} />} data-qn-tip={t('可在项目管理中恢复显示')} onSelect={() => void setHidden(project, true)}>
              {t('隐藏项目')}
            </MenuItem>
            <MenuItem icon={<X size={14} />} data-qn-tip={t('移除项目及其信任，保留磁盘文件')} onSelect={() => void remove(project.id)}>
              {t('移除项目')}
            </MenuItem>
          </MenuContent>
        </Menu>
      </span>
      {showRunningDot && <StatusDot className="size-(--qn-sidebar-dot-size) bg-qn-accent group-hover/project:hidden" title={runningLabel} />}
      {extraDirsOpen && (
        <ProjectExtraDirsDialog
          project={project}
          targetName={targetName}
          onClose={() => setExtraDirsOpen(false)}
          restoreFocus={() => projectButtonRef.current?.focus()}
        />
      )}
      {manageThreadsOpen && (
        <ManageThreadsDialog
          project={project}
          targetName={targetName}
          onClose={() => setManageThreadsOpen(false)}
          restoreFocus={() => projectButtonRef.current?.focus()}
        />
      )}
    </div>
  )
}

// Tailwind needs complete class names in the source, so the colour list lives here.
const PROJECT_COLORS = [
  'bg-qn-project-1', 'bg-qn-project-2', 'bg-qn-project-3', 'bg-qn-project-4', 'bg-qn-project-5',
  'bg-qn-project-6', 'bg-qn-project-7', 'bg-qn-project-8', 'bg-qn-project-9',
]

function ProjectInitial({ name }: { name: string }) {
  const text = projectInitials(name)
  const color = PROJECT_COLORS[projectAvatarSlot(name) - 1]
  // SVG centres by glyph geometry; a CSS line box would leave capitals too high.
  // Letters and digits sit on the baseline, 0.36em below the middle. Chinese, Japanese and Korean use the central baseline.
  const latin = /^[\p{Script=Latin}\p{N}]+$/u.test(text)
  const pair = Array.from(text).length > 1
  return (
    <span aria-hidden className={`inline-flex size-(--qn-tree-icon-size) shrink-0 rounded-md text-white ${color}`}>
      <svg width="18" height="18" viewBox="0 0 18 18" className="block">
        <text
          x="9"
          y={!latin ? 9 : pair ? 12.25 : 13}
          textAnchor="middle"
          dominantBaseline={latin ? 'alphabetic' : 'central'}
          fontSize={pair ? 9 : 11}
          fontWeight="600"
          fill="currentColor"
        >
          {text}
        </text>
      </svg>
    </span>
  )
}

function ThreadList({ project, active, list, threads, prefs, pendingTerminals, groupKey, reveal, onActivate: activate, onNewDraft }: {
  project: Project
  active: boolean
  list: ReturnType<typeof threadListFor>
  threads: ThreadSummary[]
  prefs?: Pick<ThreadPrefs, 'names' | 'pinned' | 'orderByProject'>
  pendingTerminals: readonly AgentTerminalEntry[]
  groupKey: string | null
  reveal: ThreadListReveal | null
  onActivate: () => void
  onNewDraft: () => void
}) {
  const { targetId, path: cwd } = project
  // 传给 memo 行的回调保持同一引用，列表刷新时内容未变的行不重绘。
  const latestActivate = useRef(activate)
  latestActivate.current = activate
  const onActivate = useMemo(() => () => latestActivate.current(), [])
  const ready = useTargets((s) => s.states[targetId]?.state === 'ready')
  const threadsLoading = list?.loading ?? ready
  const threadsError = list?.error
  const chatKey = useCodex((s) => active && s.currentTargetId === targetId && s.currentCwd === cwd && s.currentThreadId
    ? threadKey(s.currentAgent, s.currentThreadId) : null)
  // 终端对话最大化时，正在显示的 Agent 终端对应的会话行算作当前行。
  const terminalExpanded = useTerminalDockExpanded(active)
  const termId = useExpandedTerminalId(targetId, cwd)
  const terminalThread = useAgentTerminals((s) => active && termId
    ? Object.entries(s.links[targetId] ?? {}).find(([, link]) => link.termId === termId)?.[0] ?? null
    : null)
  // 组内切到普通 Shell 时仍高亮所属对话。新终端占位行自行高亮，避免同时选中两行。
  const pendingSelected = active && termId && pendingTerminals.some((entry) => entry.termId === termId)
  const currentKey = pendingSelected ? null
    : terminalExpanded ? terminalThread ?? groupKey ?? chatKey : chatKey ?? groupKey
  const openingKey = useCodex(({ openingThread }) => reveal && openingThread?.targetId === targetId
    ? threadKey(openingThread.agent, openingThread.threadId) : null)
  // 只取打开错误这一项：订阅整个 sessions 会让每个流式增量都重渲染整棵会话树。
  const openError = useCodex((s) => active ? s.sessions[sessionKey(targetId, s.currentAgent)]?.openError ?? null : null)
  const refreshThreads = useCodex((s) => s.refreshThreads)
  const pendingDraft = useCodex((s) => pendingDraftFor(s, targetId, cwd))
  const newChatDraft = useNewChatDraft(targetId, cwd, terminalExpanded)
  const launches = useProjectLaunches(targetId, cwd)
  const previewCount = useSettings((s) => s.settings.general.sessionPreviewCount)
  const [pages, setPages] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)

  const revealKey = useAgentTerminals((s) => reveal?.termId
    ? Object.entries(s.links[targetId] ?? {}).find(([, link]) => link.termId === reveal.termId)?.[0] : undefined)
  const bindings = useAgentTerminals((s) => s.bindings[targetId])
  // 终端占位行与正式会话一起拖动排序，创建中的占位行很快会被替换，固定在最前。
  const newChatTitle = t('新对话')
  const tools = useSyncExternalStore(threadTools.subscribe, () => threadTools.get()[toolsKey(null, targetId)])
  const [showLater, setShowLater] = useState(false)
  const laterEnabled = useSettings((s) => s.settings.general.showLater)
  const later = useMemo(() => laterEnabled ? threads.filter((thread) => laterAt(tools, thread)) : [], [laterEnabled, threads, tools])
  const sortable = useMemo(() => mergePendingRows(later.length ? threads.filter((thread) => !later.includes(thread)) : threads,
    pendingTerminals.map((entry) => ({
      entry, key: pendingTerminalOrderKey(entry, bindings ?? {}),
      title: pendingAgentTerminalTitle(entry, list?.threads ?? [], prefs?.names) ?? newChatTitle,
    })), prefs, project.id),
  [later, threads, pendingTerminals, bindings, prefs, project.id, list?.threads, newChatTitle])
  const deleteTitleSuffixes = useMemo(() => duplicateTitleSuffixes(sortable), [sortable])
  const pending = [
    ...(newChatDraft ? [{ unsent: newChatDraft }] : []),
    ...(pendingDraft ? [{ draft: pendingDraft }] : []),
    ...launches.map((launch) => ({ launch })),
  ]
  // 占位行和正式会话共用预览名额。
  const rows = [...pending, ...sortable]
  const indexOfRow = (key: string | null | undefined, terminalId: string | null) => {
    if (!key && !terminalId) return -1
    return rows.findIndex((row) => 'agent' in row
      ? key === threadKey(row.agent, row.id)
      : 'entry' in row && row.entry.termId === terminalId)
  }
  const currentIndex = indexOfRow(currentKey, active ? termId : null)
  const revealIndex = reveal?.termId ? indexOfRow(revealKey, reveal.termId) : -1
  const { shown: preview, remaining, canCollapse } = projectThreadPreview(rows, previewCount, pages, currentIndex)
  const shown: typeof sortable = []
  const shownPending: typeof pending = []
  for (const row of preview) {
    if ('unsent' in row || 'draft' in row || 'launch' in row) shownPending.push(row)
    else shown.push(row)
  }
  const orderKey = (row: (typeof sortable)[number]) => 'entry' in row ? row.key : threadKey(row.agent, row.id)
  const moreLabel = t('显示更多（{count} 条）', { count: remaining })
  const sort = useSidebarSort(shown.map((row) => {
    const id = orderKey(row)
    return { id, group: 'agent' in row && prefs?.pinned[id] !== undefined ? 1 : 0 }
  }), (id, anchorId, placement) => {
    const order = sortable.map(orderKey)
    const next = moveId(order, id, anchorId, placement)
    if (next !== order) useThreadPrefs.getState().setProjectOrder(targetId, project.id, next)
  })

  useEffect(() => {
    if (!reveal) return
    const finish = useUi.getState().finishThreadListReveal
    if (reveal.termId) {
      if (!active) return finish(reveal)
      const container = listRef.current
      if (!container) return
      // 已进入列表的会话按会话行定位，尚未进入列表的按终端占位行定位。
      const needed = projectThreadRevealPages(previewCount, revealIndex, currentIndex)
      if (needed > pages) return setPages(needed)
      const row = container.querySelector<HTMLButtonElement>(`[data-term-row="${CSS.escape(reveal.termId)}"] button`)
        ?? (revealKey ? container.querySelector<HTMLButtonElement>(`[data-sort-row="${CSS.escape(revealKey)}"] button`) : null)
      if (!row && threadsLoading) return
      const element = row ?? container
      element.focus({ preventScroll: true })
      element.scrollIntoView({ block: row ? 'nearest' : 'start', inline: 'nearest' })
      return finish(reveal)
    }
    if (!active || reveal.threadKey !== currentKey) {
      if (active && reveal.threadKey && reveal.threadKey === openingKey) return
      finish(reveal)
      return
    }
    const container = listRef.current
    if (!container) return
    const row = currentKey ? container.querySelector<HTMLButtonElement>('button[aria-current="true"]') : null
    // 展开项目时列表可能刚开始加载，等会话行出现后再定位。
    if (currentKey && !row && threadsLoading) return
    const element = row ?? container
    element.focus({ preventScroll: true })
    element.scrollIntoView({ block: row ? 'nearest' : 'start', inline: 'nearest' })
    finish(reveal)
  }, [reveal, active, currentKey, openingKey, threads, threadsLoading, revealKey, revealIndex, currentIndex, previewCount, pages])

  return (
    <div ref={listRef} role="group" aria-label={t('{name}对话列表', { name: project.name })} tabIndex={-1} className="flex flex-col gap-0.5 pt-0.5 pb-1.5">
      {shownPending.map((row) => {
        if ('unsent' in row) {
          const agent = row.unsent?.agent
          return <NewChatRow key="unsent" unsent onClick={() => {
            // Go back to the draft itself; the regular new chat entry may start a terminal instead.
            onActivate()
            openDraft(agent)
          }} />
        }
        if ('draft' in row) return <PendingThreadRow key="draft" title={row.draft.title} />
        return <LaunchingTerminalRow key={`launch:${row.launch.id}`} launch={row.launch} />
      })}

      {threadsLoading && rows.length === 0 && (
        <div className="py-1.5 pl-(--qn-tree-title-start)">
          <Spinner label={t('加载对话…')} />
        </div>
      )}

      {list && !threadsLoading && rows.length === 0 && !later.length && !threadsError && (
        <NewChatRow onClick={onNewDraft} />
      )}

      {shown.map((row, index) => {
        const key = orderKey(row)
        if ('entry' in row) return (
          <div key={terminalRowKey(row.entry.termId)} className="relative" data-sort-row={key}>
            <TerminalPendingThreadRow entry={row.entry} targetId={targetId} projectCwd={cwd} title={row.title} showGit={ready && project.trusted}
              current={active && row.entry.termId === termId} onActivate={onActivate} sortProps={sort.handle(index)} />
          </div>
        )
        return (
          <div key={key} className="relative" data-sort-row={key}>
            <ThreadRow thread={row} targetId={targetId} projectCwd={cwd} showGit={ready && project.trusted} deleteTitleSuffix={deleteTitleSuffixes.get(key)} current={key === currentKey} onActivate={onActivate} sortProps={sort.handle(index)} />
          </div>
        )
      })}

      {later.length > 0 && <>
        <button type="button" aria-expanded={showLater} className="qn-button-subtle qn-button-quiet qn-button-sm ml-(--qn-tree-title-start) flex items-center gap-1 text-qn-muted"
          onClick={() => setShowLater(!showLater)}>
          {showLater ? <ChevronDown size={14} /> : <ChevronRight size={14} />}{t('稍后')} · {later.length}
        </button>
        {showLater && later.map((thread) => <ThreadRow key={threadKey(thread.agent, thread.id)} thread={thread}
          targetId={targetId} projectCwd={cwd} showGit={ready && project.trusted} current={threadKey(thread.agent, thread.id) === currentKey} onActivate={onActivate} />)}
      </>}
      {(remaining > 0 || canCollapse) && (
        <div className="flex min-h-7 pl-(--qn-tree-title-start) font-(family-name:--qn-session-font-family) text-[length:max(10px,calc(var(--qn-session-font-size)_-_2px))] leading-tight text-qn-muted">
          {remaining > 0 && (
            <button type="button" className="flex-1 rounded-lg py-0.5 text-left hover:bg-qn-hover hover:text-qn-text"
              aria-label={`${moreLabel} · ${project.name}`} aria-expanded={false} onClick={() => setPages(pages + 1)}>
              {moreLabel}
            </button>
          )}
          {canCollapse && (
            <button type="button" className="rounded-lg py-0.5 text-left hover:bg-qn-hover hover:text-qn-text only:flex-1 not-only:px-2"
              aria-label={`${t('收起')} · ${project.name}`} aria-expanded onClick={() => setPages(0)}>
              {t('收起')}
            </button>
          )}
        </div>
      )}

      {/* 打开失败的原因已在对话区横幅展示，这里只在两者不同时补充。 */}
      {threadsError && threadsError !== openError && (
        <ErrorNote
          message={threadsError}
          variant="compact"
          className="mx-1 mt-1"
          onRetry={() => void refreshThreads({ targetId, cwd })}
        />
      )}
      {threadsError && threadsError === openError && (
        <div className="py-1 pl-(--qn-tree-title-start) font-(family-name:--qn-session-font-family) text-[length:var(--qn-session-detail-font-size)] leading-tight text-qn-muted">{t('对话列表不可用')}</div>
      )}
    </div>
  )
}

/** 拖动握把：16px 网格上整数坐标的实心圆点，避免 lucide 描边圆点缩小后发虚。 */
function DragHandleIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" shapeRendering="geometricPrecision" aria-hidden>
      {[4, 8, 12].map((y) => (
        <g key={y}>
          <circle cx="6" cy={y} r="1.5" />
          <circle cx="10" cy={y} r="1.5" />
        </g>
      ))}
    </svg>
  )
}
