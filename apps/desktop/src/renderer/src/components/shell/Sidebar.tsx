import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Archive, ArrowUpDown, CalendarClock, ChevronsDownUp, ChevronsUpDown, Clock, Ellipsis, FolderCog, Funnel, List, ListTree, Network, Plus, Search, Settings, Smartphone, SquareKanban, SquarePen, Upload } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { t } from '@qn/codex-client'
import type { Project } from '../../../../shared/backendApi'
import { boardAttention } from '../../features/delegation/delegationModel'
import { openDelegationBoard, useDelegation } from '../../features/delegation/delegationStore'
import { HelpMenu } from '../../features/help/HelpMenu'
import { attentionCount } from '../../features/schedule/scheduleApi'
import { openScheduleCenter, useSchedules } from '../../features/schedule/scheduleStore'
import { Segmented } from '../../features/settings/fields'
import { checkForAppUpdates } from '../../features/updates/AppUpdateDialog'
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH } from '../../lib/layout'
import { orderByIds } from '../../lib/listOrder'
import { projectRecency, sortByRecency } from '../../lib/projectRecency'
import { isServerUpdatePending, isTargetActive } from '../../lib/targetStatus'
import { threadKey, type ThreadSummary } from '../../lib/threads'
import { threadListFor, useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { mixedProjectsOf, projectListOf, useProjects, type WorkspaceLayout } from '../../store/projects'
import { hasUnseenSshFailure, sidebarTargets, useTargets } from '../../store/targets'
import { startThreadAttention } from '../../store/threadAttention'
import { useUi } from '../../store/ui'
import { LegacyBanner } from '../LegacyImport'
import { ResizeHandle } from '../ResizeHandle'
import { SearchField } from '../SearchField'
import { StatusDot } from '../StatusDot'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger, Tip } from '../primitives'
import { targetDisplayName } from '../targetName'
import { ErrorNote, IconButton } from '../ui'
import { ArchivedThreadsDialog } from './ArchivedThreadsDialog'
import { ProjectManagerDialog } from './ProjectManagerDialog'
import { MixedProjectTree, ProjectTree, ProjectTreeStatus } from './ProjectTree'
import { TargetConnectError, TargetSectionHeader, type TargetActions } from './TargetSwitcher'
import { WorkspaceSearchResults, type WorkspaceSearchScope } from './WorkspaceSearchResults'
import { useSidebarSort } from './useSidebarSort'
import { startConversation } from '../../features/terminal/agentConversation'
import { useTerminalDockExpanded } from '../../features/terminal/dockState'

const COLLAPSED_KEY = 'qn-sidebar-collapsed-targets'
const LAYOUT_KEY = 'qn-sidebar-workspace-layout'
const SORT_KEY = 'qn-sidebar-project-sort'
type ProjectSort = 'manual' | 'recent'
const workspaceButtonClass = 'h-7 w-7'
const versionClass = 'ml-auto max-w-full truncate px-1 font-(family-name:--qn-sidebar-font-family) text-[length:var(--qn-sidebar-list-detail-font-size)]'
const expandedWorkspaceButtonCount = 6
function readLayout(): WorkspaceLayout {
  try {
    return localStorage.getItem(LAYOUT_KEY) === 'grouped' ? 'grouped' : 'mixed'
  } catch {
    return 'mixed'
  }
}
function readSort(): ProjectSort {
  try {
    return localStorage.getItem(SORT_KEY) === 'recent' ? 'recent' : 'manual'
  } catch {
    return 'manual'
  }
}
function persist(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // 存储不可用时只在本次运行内生效。
  }
}
function readCollapsed(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]')
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

/**
 * 侧栏（参考 Codex）：新会话 → 工作区（多个目标同时铺开，每个目标下挂项目/会话树）→ 底部入口。
 * 同时操作多台远程机器时不用来回切换：点哪个目标下的项目，主区就切到那个目标。
 */
export function Sidebar({
  onImport,
  onMobile,
  onRemoteConnections,
  onSettings,
  onAddProject,
  ...targetActions
}: TargetActions & {
  onImport: () => void
  onMobile: () => void
  onRemoteConnections: () => void
  onSettings: () => void
  onAddProject: (trigger: HTMLButtonElement) => void
}) {
  const width = useUi((s) => s.sidebarWidth)
  const setWidth = useUi((s) => s.setSidebarWidth)
  const targets = useTargets((s) => s.targets)
  const sidebarIds = useTargets((s) => s.sidebarIds)
  const sidebarOrder = useTargets((s) => s.sidebarOrder)
  const moveSidebarTarget = useTargets((s) => s.moveSidebarTarget)
  const selectedId = useTargets((s) => s.selectedId)
  const loaded = useTargets((s) => s.loaded)
  const loadError = useTargets((s) => s.error)
  const serverUpdatePending = useTargets((s) => s.targets.some((target) => isServerUpdatePending(s.states[target.id])))
  const sshConnectionFailed = useTargets(hasUnseenSshFailure)
  const connectionsLabel = [t('远程连接')]
  if (sshConnectionFailed) connectionsLabel.push(t('连接失败'))
  if (serverUpdatePending) connectionsLabel.push(t('Server 待更新'))
  const shown = sidebarTargets(targets, sidebarIds, selectedId)
  // 会话行的待处理角标从各连接同步。
  useEffect(startThreadAttention, [])
  const listRef = useRef<HTMLDivElement>(null)
  const [collapsed, setCollapsed] = useState(readCollapsed)
  const setTargetCollapsed = (id: string, isCollapsed: boolean) =>
    setCollapsed((list) => {
      if (list.includes(id) === isCollapsed) return list
      const next = isCollapsed ? [...list, id] : list.filter((item) => item !== id)
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next))
      } catch {
        // 存储不可用时只在本次运行内生效。
      }
      return next
    })
  const [layout, setLayout] = useState(readLayout)
  const grouped = layout === 'grouped'
  const orderedTargets = grouped ? orderByIds(shown, sidebarOrder) : shown
  const revealTargetId = useUi((s) => s.threadListReveal?.focusProject ? s.threadListReveal.targetId : null)
  const isTargetCollapsed = (id: string) => collapsed.includes(id) && revealTargetId !== id
  const visibleTargetIds = shown.filter(({ id }) => !grouped || !isTargetCollapsed(id)).map(({ id }) => id)
  const anyProjectExpanded = useProjects((state) => {
    let hasVisibleProjects = false
    for (const targetId of visibleTargetIds) {
      const collapsedIds = state.treeByTarget.get(targetId)?.collapsedIds
      for (const project of projectListOf(state, targetId).projects) {
        if (project.hidden) continue
        if (!collapsedIds?.includes(project.id)) return true
        hasVisibleProjects = true
      }
    }
    return hasVisibleProjects ? false : null
  })
  const changeLayout = (next: WorkspaceLayout) => {
    setLayout(next)
    persist(LAYOUT_KEY, next)
  }
  const [sort, setSort] = useState(readSort)
  const recent = sort === 'recent'
  const appliedRecency = useUi((s) => s.recentProjectRecency)
  const changeSort = (next: ProjectSort) => {
    if (next === sort) return
    if (next === 'recent' && listRef.current) listRef.current.scrollTop = 0
    if (next === 'manual') useUi.setState({ recentProjectRecency: null })
    setSort(next)
    persist(SORT_KEY, next)
  }
  const readyIds = useTargets(useShallow((s) => recent ? shown.map(({ id }) => id).filter((id) => s.states[id]?.state === 'ready') : []))
  useEffect(() => {
    if (!recent) return
    const state = useCodex.getState()
    // 每台已连接主机读一次完整对话列表，收起的项目也能参与排序。
    for (const targetId of readyIds) {
      if (!threadListFor(state, targetId, null)) void state.refreshThreads({ targetId, cwd: null })
    }
  }, [recent, readyIds])
  const threadLists = useCodex((s) => recent ? s.threadLists : null)
  const sortProjects = useProjects((s) => recent ? s.byTarget : null)
  const latestRecency = useMemo(() => threadLists && sortProjects
    ? projectRecency(Object.values(sortProjects).flatMap(({ projects }) => projects), Object.values(threadLists))
    : undefined, [threadLists, sortProjects])
  const recency = recent ? appliedRecency ?? latestRecency : undefined
  useLayoutEffect(() => {
    if (recent && !appliedRecency && latestRecency?.size) useUi.setState({ recentProjectRecency: latestRecency })
  }, [recent, appliedRecency, latestRecency])
  const pendingRecency = useProjects((state) => {
    if (!recent || !appliedRecency || !latestRecency || appliedRecency === latestRecency) return undefined
    const lists = grouped
      ? visibleTargetIds.map((id) => projectListOf(state, id).projects)
      : [mixedProjectsOf(state, visibleTargetIds)]
    const orderChanged = lists.some((projects) => {
      const visible = projects.filter(({ hidden }) => !hidden)
      const current = sortByRecency(visible, appliedRecency, state.pinned)
      return sortByRecency(visible, latestRecency, state.pinned).some(({ id }, index) => id !== current[index]?.id)
    })
    return orderChanged ? latestRecency : undefined
  })
  const sortActionLabel = pendingRecency ? t('按最新活动重新排序') : recent ? t('切回手动排序') : t('按最近更新排序')
  // 终端最大化时盖住主区，侧栏改由正在显示的终端会话行标为当前，顶部入口不再高亮。
  const terminalExpanded = useTerminalDockExpanded()
  const dockView = useDock((s) => s.view)
  const schedulesView = dockView === 'schedules' && !terminalExpanded
  const boardView = dockView === 'delegations' && !terminalExpanded
  // 派发看板：开启派发或已有任务时才显示入口，徽标是需要你处理的任务数。
  const showBoard = useDelegation((s) => s.settings.enabled || Object.keys(s.tasks).length > 0)
  const boardAttentionCount = useDelegation((s) => boardAttention(Object.values(s.tasks)))
  const isDraft = useCodex((s) => s.currentThreadId === null)
    && dockView !== 'schedules' && dockView !== 'delegations' && !terminalExpanded
  const scheduleAttention = useSchedules((s) => attentionCount(s.byTarget))
  const [version, setVersion] = useState('')
  const [archiveOpen, setArchiveOpen] = useState(false)
  const [managerOpen, setManagerOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchScope, setSearchScope] = useState<WorkspaceSearchScope>('projects')
  const [query, setQuery] = useState('')
  const [compactToolbar, setCompactToolbar] = useState(false)
  const workspaceHeader = useRef<HTMLDivElement>(null)
  const workspaceTitle = useRef<HTMLSpanElement>(null)
  const workspaceLabel = t('工作区')
  const filterLabel = t('筛选')
  const filterItems = (
    <>
      <MenuLabel>{t('显示方式')}</MenuLabel>
      <MenuRadioGroup value={layout} onValueChange={(value) => changeLayout(value as WorkspaceLayout)}>
        <MenuRadioItem value="mixed" icon={<List size={14} />}>{t('按项目显示')}</MenuRadioItem>
        <MenuRadioItem value="grouped" icon={<ListTree size={14} />}>{t('按主机分组')}</MenuRadioItem>
      </MenuRadioGroup>
      <MenuSeparator />
      <MenuLabel>{t('排序')}</MenuLabel>
      <MenuRadioGroup value={sort} onValueChange={(value) => changeSort(value as ProjectSort)}>
        <MenuRadioItem value="manual" icon={<ArrowUpDown size={14} />}>{t('手动排序')}</MenuRadioItem>
        <MenuRadioItem value="recent" icon={<Clock size={14} />}>{t('最近更新')}</MenuRadioItem>
      </MenuRadioGroup>
    </>
  )
  const keyword = searchOpen && !revealTargetId ? query.trim().toLowerCase() : ''
  const hostSort = useSidebarSort(grouped && !keyword ? orderedTargets.map(({ id }) => ({ id, group: 0 })) : [], moveSidebarTarget)
  const searchLabel = searchScope === 'projects' ? t('搜索项目') : t('搜索会话')
  const searchId = useId()
  const searchButton = useRef<HTMLButtonElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const searchResults = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const header = workspaceHeader.current!
    const title = workspaceTitle.current!
    const button = searchButton.current!
    const measure = () => {
      // 标题和工具栏之间也留一个按钮间距，标题宽度随语言和字体变化。
      const gap = Number.parseFloat(getComputedStyle(header).columnGap) || 0
      const buttonWidth = Number.parseFloat(getComputedStyle(button).width) || button.offsetWidth
      const requiredWidth = title.getBoundingClientRect().width + (buttonWidth + gap) * expandedWorkspaceButtonCount
      setCompactToolbar(header.getBoundingClientRect().width < requiredWidth)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(header)
    observer.observe(title)
    observer.observe(button)
    return () => observer.disconnect()
  }, [])

  // 从创建项目对话框返回时，展开对应主机并让选中的项目可见。
  useEffect(() => {
    if (!revealTargetId) return
    if (grouped) setTargetCollapsed(revealTargetId, false)
    setSearchOpen(false)
    setSearchScope('projects')
    setQuery('')
  }, [revealTargetId, grouped])

  const resetSearch = () => {
    setSearchOpen(false)
    setSearchScope('projects')
    setQuery('')
  }

  const closeSearch = () => {
    resetSearch()
    searchButton.current?.focus()
  }

  const openSearchResult = (project: Project, thread?: ThreadSummary) => {
    const { targetId } = project
    const targets = useTargets.getState()
    if (targets.selectedId !== targetId) targetActions.onSelect(targetId)
    else if (!isTargetActive(targets.states[targetId]?.state ?? 'idle')) targetActions.onConnect(targetId)
    if (grouped) setTargetCollapsed(targetId, false)
    const projects = useProjects.getState()
    const state = useCodex.getState()
    const inProject = state.currentTargetId === targetId && state.currentCwd === project.path && projects.selectedId === project.id
    if (inProject) projects.setExpanded(project, true)
    else void projects.select(project)
    resetSearch()
    if (thread && !(inProject && state.currentAgent === thread.agent && state.currentThreadId === thread.id)) {
      void state.openThread(thread.id, thread.agent)
    }
    useUi.getState().revealThreadList({
      targetId, projectId: project.id, threadKey: thread ? threadKey(thread.agent, thread.id) : null, focusProject: !thread,
    })
  }
  // 搜索词为空时仍显示项目树，点击项目沿用搜索结果的定位流程。
  const onSearchProject = searchOpen && !keyword ? openSearchResult : undefined

  useEffect(() => {
    void window.qn?.version().then(setVersion).catch(() => undefined)
  }, [])

  const versionLabel = `v${version}`
  const checkUpdateLabel = t('检查更新')
  const canCheckUpdates = window.qn?.platform === 'win32' && window.qn.updates

  return (
    <aside
      className="qn-enter qn-vt-sidebar relative flex shrink-0 flex-col bg-qn-sidebar"
      style={{ width, ['--qn-enter-order' as string]: 1 }}
    >
      <div className="px-2 pt-2">
        <button
          type="button"
          aria-current={isDraft ? 'page' : undefined}
          className={`group flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2.5 py-0.5 font-(family-name:--qn-sidebar-font-family) text-[length:var(--qn-sidebar-font-size)] leading-tight outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover ${
            isDraft ? 'bg-qn-nav-selected font-semibold text-qn-text' : 'text-qn-text/90 hover:bg-qn-hover'
          }`}
          onClick={() => startConversation()}
        >
          <SquarePen size={16} className={isDraft ? 'text-qn-brand' : 'text-qn-muted'} />
          <span className="flex-1 text-left">{t('新对话')}</span>
          <kbd className="hidden rounded-md bg-qn-inset px-1 font-sans text-[length:var(--qn-sidebar-list-detail-font-size)] text-qn-dim group-hover:inline">
            Ctrl N
          </kbd>
        </button>
        <button
          type="button"
          className="flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2.5 py-0.5 text-left font-(family-name:--qn-sidebar-font-family) text-[length:var(--qn-sidebar-font-size)] leading-tight text-qn-text outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
          onClick={() => setArchiveOpen(true)}
        >
          <Archive size={16} className="text-qn-muted" aria-hidden="true" />
          {t('已归档对话')}
        </button>
        <button
          type="button"
          aria-current={schedulesView ? 'page' : undefined}
          className={`flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2.5 py-0.5 text-left font-(family-name:--qn-sidebar-font-family) text-[length:var(--qn-sidebar-font-size)] leading-tight outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover ${
            schedulesView ? 'bg-qn-nav-selected font-semibold text-qn-text' : 'text-qn-text hover:bg-qn-hover'
          }`}
          onClick={openScheduleCenter}
        >
          <CalendarClock size={16} className={schedulesView ? 'text-qn-brand' : 'text-qn-muted'} aria-hidden="true" />
          <span className="flex-1">{t('定时任务')}</span>
          {scheduleAttention > 0 && (
            <span
              className="min-w-5 rounded-full bg-qn-warn/15 px-1.5 text-center font-sans text-[length:var(--qn-sidebar-list-detail-font-size)] font-medium leading-5 text-qn-warn tabular-nums"
              data-qn-tip={t('{count} 项定时任务需要处理', { count: scheduleAttention })}
            >
              <span aria-hidden="true">{scheduleAttention > 99 ? '99+' : scheduleAttention}</span>
              <span className="sr-only">{t('{count} 项定时任务需要处理', { count: scheduleAttention })}</span>
            </span>
          )}
        </button>
        {showBoard && (
          <button
            type="button"
            aria-current={boardView ? 'page' : undefined}
            className={`flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2.5 py-0.5 text-left font-(family-name:--qn-sidebar-font-family) text-[length:var(--qn-sidebar-font-size)] leading-tight outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover ${
              boardView ? 'bg-qn-nav-selected font-semibold text-qn-text' : 'text-qn-text hover:bg-qn-hover'
            }`}
            onClick={openDelegationBoard}
          >
            <SquareKanban size={16} className={boardView ? 'text-qn-brand' : 'text-qn-muted'} aria-hidden="true" />
            <span className="flex-1">{t('派发看板')}</span>
            {boardAttentionCount > 0 && (
              <span
                className="min-w-5 rounded-full bg-qn-warn/15 px-1.5 text-center font-sans text-[length:var(--qn-sidebar-list-detail-font-size)] font-medium leading-5 text-qn-warn tabular-nums"
                data-qn-tip={t('{count} 个派发任务需要你处理', { count: boardAttentionCount })}
              >
                <span aria-hidden="true">{boardAttentionCount > 99 ? '99+' : boardAttentionCount}</span>
                <span className="sr-only">{t('{count} 个派发任务需要你处理', { count: boardAttentionCount })}</span>
              </span>
            )}
          </button>
        )}
      </div>

      <div className="pb-0.5 pl-4 pr-2 pt-3">
        <div ref={workspaceHeader} className="flex items-center gap-0.5">
          <div className="relative min-w-0 flex-1 font-(family-name:--qn-sidebar-font-family) text-[length:var(--qn-sidebar-list-font-size)] text-qn-muted">
            <span className="block truncate" data-qn-tip={workspaceLabel}>{workspaceLabel}</span>
            <span ref={workspaceTitle} aria-hidden="true" className="invisible absolute left-0 top-0 w-max whitespace-nowrap">{workspaceLabel}</span>
          </div>
          <IconButton
            ref={searchButton}
            label={t('搜索对话或项目')}
            className={`${workspaceButtonClass} aria-expanded:bg-qn-active aria-expanded:text-qn-text`}
            aria-expanded={searchOpen}
            aria-controls={searchId}
            onClick={() => {
              if (searchOpen) closeSearch()
              else {
                useUi.setState({ threadListReveal: null })
                setSearchOpen(true)
              }
            }}
          >
            <Search size={15} aria-hidden />
          </IconButton>
          <IconButton
            label={sortActionLabel}
            className={`${workspaceButtonClass} relative data-[active=true]:bg-qn-active data-[active=true]:text-qn-text`}
            data-active={recent}
            onClick={() => {
              if (pendingRecency) useUi.setState({ recentProjectRecency: pendingRecency })
              else changeSort(recent ? 'manual' : 'recent')
            }}
          >
            <Clock size={15} aria-hidden />
            {pendingRecency && <span className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-qn-brand" aria-hidden />}
          </IconButton>
          <IconButton
            label={anyProjectExpanded ? t('收起全部对话') : t('展开全部对话')}
            className={workspaceButtonClass}
            aria-expanded={anyProjectExpanded ?? undefined}
            disabled={anyProjectExpanded === null}
            onClick={() => useProjects.getState().setVisibleProjectsExpanded(visibleTargetIds, !anyProjectExpanded)}
          >
            {anyProjectExpanded ? <ChevronsDownUp size={15} aria-hidden /> : <ChevronsUpDown size={15} aria-hidden />}
          </IconButton>
          {compactToolbar ? (
            <Menu>
              <MenuTrigger asChild>
                <IconButton label={t('更多工作区操作')} className={`${workspaceButtonClass} data-[state=open]:bg-qn-active data-[state=open]:text-qn-text`}>
                  <Ellipsis size={15} aria-hidden />
                </IconButton>
              </MenuTrigger>
              <MenuContent side="bottom" align="start">
                {filterItems}
                <MenuSeparator />
                <MenuItem icon={<FolderCog size={14} />} onSelect={() => setManagerOpen(true)}>{t('项目管理')}</MenuItem>
              </MenuContent>
            </Menu>
          ) : (
            <>
              <Menu>
                <MenuTrigger asChild>
                  <IconButton label={filterLabel} className={`${workspaceButtonClass} data-[state=open]:bg-qn-active data-[state=open]:text-qn-text`}>
                    <Funnel size={15} aria-hidden />
                  </IconButton>
                </MenuTrigger>
                <MenuContent side="bottom" align="start">{filterItems}</MenuContent>
              </Menu>
              <IconButton label={t('项目管理')} className={workspaceButtonClass} onClick={() => setManagerOpen(true)}>
                <FolderCog size={15} aria-hidden />
              </IconButton>
            </>
          )}
          <IconButton label={t('新增项目')} className={workspaceButtonClass} aria-haspopup="dialog" onClick={(event) => onAddProject(event.currentTarget)}>
            <Plus size={15} aria-hidden />
          </IconButton>
        </div>
      </div>

      <div id={searchId} role="search" hidden={!searchOpen} className="shrink-0 px-2 pb-1 pt-1"
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return
          event.preventDefault()
          event.stopPropagation()
          closeSearch()
        }}>
        {searchOpen && (
          <div className="flex min-h-8 items-center gap-1 rounded-lg border border-qn-outline bg-qn-field py-0.5 pl-2.5 pr-0.5 focus-within:border-qn-outline-hover">
            <SearchField
              ref={searchInput}
              autoFocus
              label={searchLabel}
              placeholder={searchLabel}
              className="flex-1"
              inputClassName="w-full py-1 text-ui-sm outline-none"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                if (searchResults.current) searchResults.current.scrollTop = 0
              }}
              onClear={query ? () => {
                setQuery('')
                searchInput.current?.focus()
              } : undefined}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key !== 'Enter' && event.key !== 'ArrowDown') return
                const first = searchResults.current?.querySelector<HTMLButtonElement>('button[data-search-result]')
                if (!first) return
                event.preventDefault()
                if (event.key === 'Enter') first.click()
                else first.focus()
              }}
            />
            <Segmented<WorkspaceSearchScope>
              value={searchScope}
              ariaLabel={t('搜索范围')}
              options={[{ value: 'projects', label: t('项目') }, { value: 'sessions', label: t('会话') }]}
              className="shrink-0 gap-0.5 rounded-md p-0.5 whitespace-nowrap [&>button]:min-h-6 [&>button]:rounded-sm [&>button]:px-1.5 [&>button]:py-0 [&>button]:text-ui-xs"
              onChange={(scope) => {
                setSearchScope(scope)
                if (searchResults.current) searchResults.current.scrollTop = 0
              }}
            />
          </div>
        )}
      </div>
      <div className="flex min-h-0 flex-1 flex-col border-y border-qn-border py-1">
        {keyword && <WorkspaceSearchResults query={keyword} scope={searchScope} targets={orderedTargets} listRef={searchResults}
          onOpen={openSearchResult} onClose={closeSearch} />}

        <div ref={listRef} hidden={!!keyword} className="qn-workspace-project-list qn-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-1">
          {!loaded && !loadError && (
            <div className="space-y-1.5 px-2 py-2">
              {[0, 1, 2].map((key) => (
                <div key={key} className="h-8 animate-pulse rounded-lg bg-qn-panel" />
              ))}
            </div>
          )}
          {grouped ? orderedTargets.map((target, index) => {
            const isCollapsed = isTargetCollapsed(target.id)
            return (
              <section key={target.id} aria-label={targetDisplayName(target)} className="qn-host-group relative" data-sort-row={target.id}>
                <TargetSectionHeader
                  target={target}
                  actions={targetActions}
                  collapsed={isCollapsed}
                  onToggle={() => setTargetCollapsed(target.id, !isCollapsed)}
                  sortProps={keyword ? undefined : hostSort.handle(index)}
                />
                {!isCollapsed && (
                  <ProjectTree
                    target={target}
                    onSelectTarget={targetActions.onSelect}
                    onOpenProject={onSearchProject}
                    recency={recency}
                    onManualSort={() => changeSort('manual')}
                    hostGuide
                  />
                )}
              </section>
            )
          }) : (
            <div className="pt-1">
              {orderedTargets.map((target) => (
                <section key={target.id} aria-label={targetDisplayName(target)} className="mb-1 empty:hidden">
                  <TargetConnectError targetId={target.id} withName onRetry={() => targetActions.onConnect(target.id)} />
                  <ProjectTreeStatus target={target} showHost />
                </section>
              ))}
              <MixedProjectTree targets={shown} hostActions={targetActions} recency={recency} onManualSort={() => changeSort('manual')} onOpenProject={onSearchProject} />
            </div>
          )}
          <ErrorNote message={loadError} variant="compact" className="mx-1 mt-1.5" />
        </div>
      </div>
      {/* 归档列表跟随活动目标：主区当前用的是哪台机器，就看哪台的归档。 */}
      {archiveOpen && selectedId && (
        <ArchivedThreadsDialog key={selectedId} targetId={selectedId} onClose={() => setArchiveOpen(false)} />
      )}
      {managerOpen && <ProjectManagerDialog initialLayout={layout} onClose={() => setManagerOpen(false)} />}

      <div className="px-2 pb-1">
        <LegacyBanner />
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-0.5 px-2 py-1.5">
        <div className="flex max-w-full flex-wrap gap-0.5">
          <IconButton label={t('手机连接')} size="sm" onClick={onMobile}>
            <Smartphone size={14} aria-hidden />
          </IconButton>
          <IconButton label={connectionsLabel.join(' · ')} size="sm" className="relative" onClick={onRemoteConnections}>
            <Network size={14} aria-hidden />
            {(sshConnectionFailed || serverUpdatePending) && (
              <StatusDot className={`pointer-events-none absolute right-0.5 top-0.5 forced-colors:outline ${sshConnectionFailed ? 'bg-qn-danger' : 'bg-qn-warn'}`} />
            )}
          </IconButton>
          <IconButton label={t('导入旧版')} size="sm" onClick={onImport}>
            <Upload size={14} aria-hidden />
          </IconButton>
          <IconButton label={t('设置')} size="sm" onClick={onSettings}>
            <Settings size={14} aria-hidden />
          </IconButton>
          <HelpMenu />
        </div>
        {version && (canCheckUpdates ? (
          <Tip label={checkUpdateLabel} align="end">
            <button
              type="button"
              className={`${versionClass} qn-press min-h-6 rounded-md text-qn-muted hover:bg-qn-hover hover:text-qn-text`}
              aria-label={`${versionLabel} · ${checkUpdateLabel}`}
              aria-haspopup="dialog"
              onClick={checkForAppUpdates}
            >
              {versionLabel}
            </button>
          </Tip>
        ) : (
          <span className={`${versionClass} text-qn-dim`} data-qn-tip={versionLabel}>{versionLabel}</span>
        ))}
      </div>
      <ResizeHandle
        orientation="vertical"
        className="absolute inset-y-0 -right-1"
        label={t('调整侧栏宽度')}
        value={width}
        min={SIDEBAR_MIN_WIDTH}
        max={SIDEBAR_MAX_WIDTH}
        onChange={setWidth}
        onReset={() => setWidth(Number.NaN)}
      />
    </aside>
  )
}
