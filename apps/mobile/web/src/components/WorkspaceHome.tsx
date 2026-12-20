import { isTargetDisabled, projectAvatarSlot, sortProjectsByRecency, t } from '@qn/codex-client'
import { ArrowUpDown, ChartColumn, Check, ChevronDown, ChevronRight, Clock, Cloud, Ellipsis, Folder, Inbox, Layers, MessageCircleMore, Monitor, Pin, RotateCw, Server } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useVisibleWorkspaceThreads } from '../agentTerminals'
import { pageName } from '../names'
import { useApp } from '../store'
import { attentionScope, useAttention } from '../threadAttention'
import { toast } from '../toast'
import type { Project, Target } from '../types'
import {
  filterProjects,
  excludeDisabledTargets,
  filterWorkspaceTargets,
  applyGroupOrder,
  groupWorkspaceThreads,
  isWorkspaceTabDoubleTap,
  openWorkspaceThread,
  orderWorkspaceProjects,
  pinnedFirst,
  placeWorkspaceGroup,
  placeWorkspaceProject,
  refreshWorkspaceProjectOrder,
  setWorkspaceSortByRecentUpdate,
  displayPath,
  showWorkspaceProject,
  stickyGroupOrder,
  useWorkspace,
  useWorkspacePreferences,
  workspaceGroupKey,
  workspaceProjectKey,
  workspaceProjectRecency,
  type WorkspaceTab,
  type WorkspaceThread,
  toggleProjectCollapse,
} from '../workspace'
import { Button, Dialog, Empty, Loading, Note } from './ui'
import { MarkReadButton } from './MarkReadButton'
import { NewSessionButton } from './NewSessionButton'
import { ProjectTools } from './ProjectTools'
import { PullToRefresh, waitForListRefresh } from './PullToRefresh'
import { SearchField } from './SearchField'
import { SortableList } from './SortableList'
import { ThreadListToggle } from './ThreadListToggle'
import { ThreadAttentionDialog } from './ThreadAttentionDialog'
import { ProjectRunningDot, ProjectThreadCount, useProjectRunning, WorkspaceThreadList } from './WorkspaceThreadList'

export { WorkspaceThreadRow } from './WorkspaceThreadRow'

const tabs: { id: WorkspaceTab; title: string }[] = [
  { id: 'sessions', title: pageName('sessions') },
  { id: 'projects', title: pageName('projects') },
  { id: 'usage', title: pageName('usage') },
  { id: 'connections', title: pageName('connections') },
]

const emptyProjects: Project[] = []
const emptyThreads: WorkspaceThread[] = []

const workspaceIcons = {
  sessions: MessageCircleMore,
  usage: ChartColumn,
  projects: Folder,
  connections: Monitor,
  refresh: RotateCw,
  more: Ellipsis,
} as const

// 每台电脑的项目分组顺序，本次运行内固定，避免项目随会话状态来回跳。
const projectGroupOrders = new Map<string, string[]>()

export function WorkspaceIcon({ name }: { name: WorkspaceTab | 'refresh' | 'more' }) {
  const Icon = workspaceIcons[name]
  return <Icon size={21} strokeWidth={1.75} aria-hidden />
}

export function WorkspaceNav({ onScrollTop }: { onScrollTop: () => void }) {
  const workspaceTab = useWorkspace((s) => s.tab)
  const setTab = useWorkspace((s) => s.setTab)
  const page = useApp((s) => s.page)
  const tab = page === 'connections' ? 'connections' : workspaceTab
  const lastTap = useRef<Parameters<typeof isWorkspaceTabDoubleTap>[0]>(null)
  function navigate(id: WorkspaceTab, pointerClick: boolean) {
    const tap = pointerClick ? { tab: id, at: performance.now() } : null
    const doubleTap = tap !== null && isWorkspaceTabDoubleTap(lastTap.current, tap)
    lastTap.current = doubleTap ? null : tap
    if (id === tab) {
      if (doubleTap) onScrollTop()
      return
    }
    setTab(id)
    if (page === 'connections') useApp.setState({ page: 'workspace' })
  }
  return (
    <nav className="qn-nav" aria-label={t('工作台')}>
      {tabs.map(({ id, title }) => (
        <button type="button" key={id} className="qn-nav-button" data-tab={id} aria-current={id === tab ? 'page' : undefined}
          onClick={(event) => navigate(id, event.detail > 0)}>
          <span><WorkspaceIcon name={id} /></span>
          {title}
        </button>
      ))}
    </nav>
  )
}

function ProjectOrigin({ target }: { target?: Target }) {
  const name = target?.kind === 'ssh' ? t('远端 · {name}', { name: target.name })
    : target?.kind === 'direct' ? t('直连 · {name}', { name: target.name }) : target?.name ?? t('离线主机')
  return <span className="qn-origin" title={target?.kind === 'local' ? undefined : target?.host}>{name}</span>
}

/** 会话分组标题里的来源小标签（rust 版样式）：远端与直连带上主机地址，同名项目也能分清在哪台机器。远端靠颜色区分，只显示地址。 */
export function ProjectSourceTag({ target }: { target?: Target }) {
  if (!target) return <span className="qn-source-tag">{t('离线主机')}</span>
  const label = target.kind === 'ssh' ? target.host
    : target.kind === 'direct' ? t('直连 · {host}', { host: target.host }) : t('本机')
  // 外层样式用 rtl 让省略号落在开头、保住地址末尾；bdi 保证文字本身仍按从左到右排。
  return <span className="qn-source-tag" data-kind={target.kind} title={target.kind === 'local' ? undefined : `${target.name} · ${target.host}:${target.port}`}><bdi dir="ltr">{label}</bdi></span>
}

function ProjectHostLabel({ target, compact = false }: { target?: Target | null; compact?: boolean }) {
  const name = target?.name ?? t('全部主机')
  const host = target && target.kind !== 'local' && target.host !== name ? target.host : undefined
  return (
    <span className={`min-w-0 flex-1${compact ? ' text-right' : ''}`}>
      <span className={compact ? 'block truncate' : 'block wrap-anywhere'}>{name}</span>
      {host && (
        <span className={`block wrap-anywhere font-mono text-xs font-normal${compact ? '' : ' text-qn-muted'}`}>
          {host}
        </span>
      )}
    </span>
  )
}

function ProjectHostFilterDialog({ targets, selectedId, onSelect, onClose }: {
  targets: Target[]
  selectedId: string | null
  onSelect: (id: string | null) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const list = useRef<HTMLDivElement>(null)
  const selectedOption = useRef<HTMLButtonElement>(null)
  const needle = query.trim().toLocaleLowerCase()
  const matches = needle ? targets.filter((target) => [target.name, target.kind === 'local' ? undefined : target.host]
    .some((value) => value?.toLocaleLowerCase().includes(needle))) : targets

  useLayoutEffect(() => {
    selectedOption.current?.scrollIntoView?.({ block: 'nearest' })
  }, [selectedId])

  return (
    <Dialog title={t('按主机筛选项目')} onClose={onClose} className="qn-project-host-dialog">
      {(targets.length > 6 || query) && <SearchField className="qn-project-host-search" label={t('搜索主机名或地址')}
        query={query} onChange={(value) => {
          if (list.current) list.current.scrollTop = 0
          setQuery(value)
        }} />}
      <div ref={list} className="qn-project-host-list" role="group" aria-label={t('主机')}
        onTouchStart={(event) => event.stopPropagation()} onTouchEnd={(event) => event.stopPropagation()}>
        {[null, ...matches].map((target) => {
          const id = target?.id ?? null
          const selected = id === selectedId
          const Icon = target === null ? Layers : target.kind === 'local' ? Monitor : Server
          return (
            <button type="button" key={id === null ? 'all' : `target:${id}`} ref={selected ? selectedOption : undefined}
              className="qn-row qn-project-filter-option" aria-pressed={selected} onClick={() => onSelect(id)}>
              <span className="qn-project-host-icon"><Icon size={16} strokeWidth={1.75} aria-hidden /></span>
              <ProjectHostLabel target={target} />
              <Check size={18} className={`shrink-0 text-qn-accent${selected ? '' : ' invisible'}`} aria-hidden />
            </button>
          )
        })}
        {needle && !matches.length && <p className="px-3 py-5 text-center text-sm text-qn-muted" role="status">{t('没有匹配的主机。')}</p>}
      </div>
    </Dialog>
  )
}

// 首字母头像与电脑版项目树一致：同样的取色算法和尺寸，同一项目在两端颜色相同。
const INITIAL_COLORS = [
  'bg-qn-avatar-1', 'bg-qn-avatar-2', 'bg-qn-avatar-3', 'bg-qn-avatar-4', 'bg-qn-avatar-5', 'bg-qn-avatar-6',
  'bg-qn-avatar-7', 'bg-qn-avatar-8', 'bg-qn-avatar-9', 'bg-qn-avatar-10', 'bg-qn-avatar-11', 'bg-qn-avatar-12',
]

function ProjectInitial({ name }: { name: string }) {
  const ch = (Array.from(name.replace(/^[^\p{L}\p{N}]+/u, ''))[0] ?? Array.from(name)[0] ?? '?').toUpperCase()
  const color = INITIAL_COLORS[projectAvatarSlot(name) - 1]
  // 用 SVG 按字形几何居中：CSS 行盒按 ascent/descent 居中，大写字母会偏上。
  // 拉丁字母/数字以基线 + 约 0.36em 让大写字高居中；中日韩字符用 central 基线。
  const latin = /^[\p{Script=Latin}\p{N}]$/u.test(ch)
  return (
    <span aria-hidden className={`inline-flex size-(--qn-session-icon-size) shrink-0 rounded-md text-white ${color}`}>
      <svg width="18" height="18" viewBox="0 0 18 18" className="block">
        <text x="9" y={latin ? 13 : 9} textAnchor="middle" dominantBaseline={latin ? 'alphabetic' : 'central'}
          fontSize="11" fontWeight="600" fill="currentColor">
          {ch}
        </text>
      </svg>
    </span>
  )
}

function WorkspaceProjectDetails({ id, targetId, target, threads }: {
  id: string
  targetId: string
  target?: Target
  threads: WorkspaceThread[]
}) {
  const running = useProjectRunning(targetId, threads)
  return (
    <div id={id} className="qn-group-title-details">
      <span className="inline-flex justify-self-center">{running && <ProjectRunningDot />}</span>
      <ProjectSourceTag target={target} />
    </div>
  )
}

export function WorkspaceProjectRow({ project, target, onOpen, sortable = false, allowCached = false }: {
  project: Project
  target?: Target
  onOpen: () => void
  sortable?: boolean
  allowCached?: boolean
}) {
  const available = !!target || allowCached
  return (
    <div className="qn-row qn-list-row">
      <button type="button" className="qn-row-trigger" onClick={onOpen} disabled={!available}>
        <span className="qn-row-copy">
          <span className="qn-list-primary qn-clamp-2" title={project.name}>{project.name}</span>
          <span className="qn-subtitle qn-mono block" title={project.path}>{displayPath(project.path)}</span>
        </span>
      </button>
      {available && <NewSessionButton project={project} iconOnly className="qn-list-action qn-new-session" />}
      <ProjectTools project={project} compact sortable={sortable} />
    </div>
  )
}

export function WorkspaceHome() {
  const tab = useWorkspace((s) => s.tab)
  const isSessions = tab === 'sessions'
  const setTab = useWorkspace((s) => s.setTab)
  const desktopId = useApp((s) => s.activeId)
  const connected = useApp((s) => s.eventsConnected)
  const repairReason = useApp((s) => s.activeId ? s.needsRepair[s.activeId] : undefined)
  const beginRepair = useApp((s) => s.beginRepair)
  const targets = useApp((s) => s.targets)
  const cachedTargets = useApp((s) => s.cachedQuotaTargets)
  const loadTargets = useApp((s) => s.loadTargets)
  const loadProjects = useWorkspace((s) => s.loadProjects)
  const projectList = useWorkspace((s) => desktopId ? s.projects[desktopId] : undefined)
  const threadList = useWorkspace((s) => desktopId ? s.threads[desktopId] : undefined) ?? emptyThreads
  const sortByRecentUpdate = useWorkspace((s) => desktopId ? s.sortByRecentUpdate[desktopId] ?? false : false)
  const appliedRecency = useWorkspace((s) => desktopId ? s.recentProjectRecency[desktopId] : undefined)
  const [query, setQuery] = useState('')
  const [threadListExpanded, setThreadListExpanded] = useState(true)
  const threadListId = useId()
  const [projectTargetId, setProjectTargetId] = useState<string | null>(null)
  const [projectFilterOpen, setProjectFilterOpen] = useState(false)
  const [attentionOpen, setAttentionOpen] = useState(false)
  const attentionCount = useAttention((snapshot) => desktopId
    ? targets.reduce((count, target) => count + (snapshot[attentionScope(desktopId, target.id)]?.length ?? 0), 0)
    : 0)
  const preferences = useWorkspacePreferences()
  const allowCached = !repairReason && (!connected || !targets.length)
  const knownTargets = targets.length ? targets : cachedTargets
  const displayTargets = useMemo(() => knownTargets.filter((target) => !isTargetDisabled(target)), [knownTargets])
  const selectedProjectTarget = displayTargets.find((target) => target.id === projectTargetId)
  const activeProjectTarget = selectedProjectTarget?.id ?? null
  const projects = useMemo(() => repairReason ? emptyProjects
    : excludeDisabledTargets(filterWorkspaceTargets(projectList?.items ?? emptyProjects, targets), knownTargets),
  [projectList?.items, repairReason, targets, knownTargets])
  const projectGroups = useMemo(() => {
    const matched = filterProjects(projects, displayTargets, query, activeProjectTarget)
    const byTarget = new Map<string, Target | undefined>(displayTargets.map((target) => [target.id, target]))
    if (allowCached) for (const { targetId } of matched) if (!byTarget.has(targetId)) byTarget.set(targetId, undefined)
    return [...byTarget].map(([targetId, target]) => ({ targetId, target, rows: pinnedFirst(orderWorkspaceProjects(
      matched.filter((item) => item.targetId === targetId), preferences?.projectOrders[targetId]), preferences?.pinnedProjects, workspaceProjectKey) }))
      .filter(({ rows }) => rows.length > 0)
  }, [projects, displayTargets, query, activeProjectTarget, preferences, allowCached])
  const visibleThreads = useVisibleWorkspaceThreads(threadList, projects, isSessions)
  const allGroups = useMemo(() => groupWorkspaceThreads(visibleThreads, projects, '', preferences), [visibleThreads, projects, preferences])
  // 记录完整列表的手动顺序，搜索时隐藏的项目也保留原位。
  const baseOrder = useMemo(() => {
    const key = desktopId ?? ''
    const next = stickyGroupOrder(allGroups.map(workspaceGroupKey), projectGroupOrders.get(key) ?? [])
    projectGroupOrders.set(key, next)
    return preferences?.groupOrder ? stickyGroupOrder(next, preferences.groupOrder) : next
  }, [allGroups, desktopId, preferences?.groupOrder])
  const latestRecency = useMemo(() => isSessions && sortByRecentUpdate
    ? workspaceProjectRecency(visibleThreads, projects)
    : undefined, [isSessions, sortByRecentUpdate, visibleThreads, projects])
  useLayoutEffect(() => {
    // 等首批项目分组出现再保存本次顺序，后台更新只用来判断是否需要重排。
    if (desktopId && latestRecency && !appliedRecency && allGroups.length) refreshWorkspaceProjectOrder(desktopId, latestRecency)
  }, [desktopId, latestRecency, appliedRecency, allGroups.length])
  const pinned = preferences?.pinnedProjects
  const manualGroups = useMemo(() => pinnedFirst(applyGroupOrder(allGroups, baseOrder), pinned, workspaceGroupKey), [allGroups, baseOrder, pinned])
  const orderedGroups = useMemo(() => sortByRecentUpdate && appliedRecency
    ? sortProjectsByRecency(manualGroups, appliedRecency, pinned ?? [], workspaceGroupKey)
    : manualGroups, [sortByRecentUpdate, appliedRecency, manualGroups, pinned])
  const pendingRecency = useMemo(() => {
    if (!appliedRecency || !latestRecency || appliedRecency === latestRecency) return undefined
    const latestOrder = sortProjectsByRecency(manualGroups, latestRecency, pinned ?? [], workspaceGroupKey)
    return latestOrder.some((group, index) => group !== orderedGroups[index]) ? latestRecency : undefined
  }, [appliedRecency, latestRecency, manualGroups, orderedGroups, pinned])
  const sortActionLabel = pendingRecency ? t('按最新活动重新排序') : sortByRecentUpdate ? t('切回手动排序') : t('按最近更新排序')
  const searching = query.trim().length > 0
  const groups = useMemo(() => searching
    ? applyGroupOrder(groupWorkspaceThreads(visibleThreads, projects, query, preferences), orderedGroups.map(workspaceGroupKey))
    : orderedGroups, [searching, visibleThreads, projects, query, preferences, orderedGroups])

  const refresh = useCallback(async (reuse = false, refreshSettings = false) => {
    if (!desktopId) return
    const targetsReady = loadTargets(reuse ? 'reuse' : 'refresh')
    await Promise.all([targetsReady, loadProjects(desktopId, { reuse, refreshSettings, targetsReady })])
  }, [desktopId, loadTargets, loadProjects])

  useEffect(() => { if (connected) void refresh(true) }, [connected, tab, refresh])

  const pullRefresh = async () => {
    await waitForListRefresh(refresh(false, isSessions))
    const workspace = useWorkspace.getState()
    if (desktopId && isSessions && sortByRecentUpdate && workspace.tab === 'sessions'
      && workspace.recentProjectRecency[desktopId] === appliedRecency) refreshWorkspaceProjectOrder(desktopId)
  }
  const showSearch = !isSessions || threadListExpanded
  const canSortGroups = !searching && !!desktopId && !sortByRecentUpdate
  const pinnedGroupCount = groups.filter((group) => preferences?.pinnedProjects?.includes(workspaceGroupKey(group))).length
  const listedThreads = useMemo(() => groups.flatMap((group) => group.threads), [groups])
  const threadCount = listedThreads.length
  const projectCount = projectGroups.reduce((sum, group) => sum + group.rows.length, 0)
  const toggleThreadList = () => {
    setThreadListExpanded(!threadListExpanded)
    toast(threadListExpanded ? t('已收起对话列表') : t('已展开对话列表'), { key: 'workspace-thread-list' })
  }
  const showTargets = () => {
    useApp.getState().cancelPendingNavigation()
    useApp.setState({ page: 'targets', targetsReturnPage: 'workspace' })
  }
  return (
    <PullToRefresh className="qn-body qn-scroll qn-workspace qn-workspace-home"
      label={pageName(isSessions ? 'sessions' : 'projects')} disabled={!desktopId || !!repairReason || (connected && projectList?.loading)}
      connection="reuse" onRefresh={pullRefresh}
      scrollKey={JSON.stringify(['workspace', tab, desktopId])}>
      {/* 大标题、电脑延迟与设置入口统一放在「连接」页，会话和项目页顶部直接从内容开始。 */}
      {repairReason && desktopId && (
        <Note message={repairReason === 'fingerprint' ? t('电脑证书已变化，请核对后重新配对。') : t('电脑已撤销此设备的授权。')}
          tone="error" actionLabel={t('重新配对')} onAction={() => beginRepair(desktopId)} />
      )}
      {connected && projectList?.error && !repairReason && (
        <Note message={t('读取项目失败，请检查电脑和网络。')} tone="error" actionLabel={t('重试')} onAction={() => void refresh()} />
      )}
      {projectList?.loading && projects.length === 0 ? <Loading text={t('正在读取项目…')} /> : (
        <>
          {/* 新建会话从各项目分组标题的 + 进入，顶部不再放全局入口。 */}
          {isSessions && <div className="qn-list-label qn-session-toolbar">
            <ThreadListToggle label={t('全部对话')} count={threadCount} expanded={threadListExpanded}
              controls={threadListId} onToggle={toggleThreadList} />
            {desktopId && <button type="button" className="qn-workspace-sort" aria-label={sortActionLabel} aria-pressed={sortByRecentUpdate} onClick={() => {
              if (pendingRecency) refreshWorkspaceProjectOrder(desktopId, pendingRecency)
              else if (sortByRecentUpdate) setWorkspaceSortByRecentUpdate(desktopId, false)
              else setWorkspaceSortByRecentUpdate(desktopId, true, allGroups.length ? workspaceProjectRecency(visibleThreads, projects) : undefined)
            }}>
              {/* 触控区保持 44px，可见部分收成胶囊；始终用文字写明当前排序，单独一个图标看不出用途。 */}
              <span className="qn-workspace-sort-chip">
                {sortByRecentUpdate ? <Clock size={14} aria-hidden /> : <ArrowUpDown size={14} aria-hidden />}
                <span aria-hidden>{sortByRecentUpdate ? t('最近更新') : t('手动排序')}</span>
                {pendingRecency && <span className="qn-workspace-sort-dot" aria-hidden />}
              </span>
            </button>}
            {/* 搜索时隐藏，避免分不清是清全部还是只清搜索结果。 */}
            {desktopId && !searching && <MarkReadButton desktopId={desktopId} threads={listedThreads} />}
          </div>}
          {(showSearch || (isSessions && desktopId)) && <div className="qn-workspace-search">
            {showSearch && <SearchField label={isSessions ? t('搜索对话标题') : t('搜索项目、主机或路径')}
              query={query} onChange={setQuery} />}
            {isSessions && desktopId && <Button className="qn-workspace-attention" aria-haspopup="dialog" aria-expanded={attentionOpen}
              aria-label={t('{label}，{count} 个对话', { label: t('待处理'), count: attentionCount })} onClick={() => setAttentionOpen(true)}>
              <Inbox size={20} aria-hidden />
              {attentionCount > 0 && <span className="qn-workspace-attention-count" aria-hidden>
                {attentionCount > 99 ? '99+' : attentionCount}
              </span>}
            </Button>}
          </div>}
          {attentionOpen && isSessions && desktopId && <ThreadAttentionDialog key={desktopId} onClose={() => setAttentionOpen(false)} />}
          <div id={isSessions ? threadListId : undefined} className={isSessions && !threadListExpanded ? 'hidden' : 'contents'}>
            {!isSessions && (
              <>
                <button type="button" className="qn-row qn-project-filter"
                  aria-haspopup="dialog" aria-expanded={projectFilterOpen} onClick={() => setProjectFilterOpen(true)}>
                  <Monitor size={17} className="shrink-0 text-qn-muted" aria-hidden />
                  <span className="shrink-0">{t('主机')}</span>
                  <ProjectHostLabel target={selectedProjectTarget} compact />
                  <ChevronDown size={16} className="shrink-0 text-qn-muted" aria-hidden />
                </button>
                {projectFilterOpen && (
                  <ProjectHostFilterDialog targets={displayTargets} selectedId={activeProjectTarget}
                    onClose={() => setProjectFilterOpen(false)} onSelect={(id) => {
                      setProjectTargetId(id)
                      setProjectFilterOpen(false)
                    }} />
                )}
                <div className="qn-list-label"><span>{t('{count} 个项目', { count: projectCount })}</span></div>
              </>
            )}
            {isSessions ? (
              groups.length ? (
                // 长按项目标题拖动整个分组；拖动期间收起会话，方便跨多个项目移动。
                <SortableList items={groups} itemKey={(group) => JSON.stringify([desktopId, workspaceGroupKey(group)])}
                  className="qn-group-sort" handle=".qn-group-title" collapse disabled={!canSortGroups} label={pageName('projects')}
                  clamp={(from, to) => from < pinnedGroupCount ? Math.min(to, pinnedGroupCount - 1) : Math.max(to, pinnedGroupCount)}
                  onMove={(from, to) => {
                    const moved = groups[from]
                    const anchor = groups[to]
                    if (desktopId && moved && anchor) placeWorkspaceGroup(desktopId, baseOrder, workspaceGroupKey(moved), workspaceGroupKey(anchor))
                  }}>
                  {({ project, threads }) => {
                    const projectKey = workspaceProjectKey(project)
                    const expanded = searching || !preferences?.collapsedProjects?.includes(projectKey)
                    // 搜索结果始终展开，退出搜索后继续使用原来的折叠状态。
                    const toggleProject = !searching && desktopId ? () => toggleProjectCollapse(desktopId, project) : undefined
                    const listId = `${threadListId}-${encodeURIComponent(projectKey)}`
                    const detailsId = `${listId}-details`
                    const target = displayTargets.find((item) => item.id === project.targetId)
                    return <section className="qn-workspace-group">
                      <div className="qn-group-heading">
                        <button type="button" className="qn-group-title" onClick={toggleProject} disabled={!toggleProject}
                          aria-label={project.name} aria-describedby={detailsId} aria-controls={listId} aria-expanded={expanded}>
                          <ProjectInitial name={project.name} />
                          <div className="flex min-w-0 items-center gap-1.5">
                            <h2 className="min-w-0 truncate">{project.name}</h2>
                            {preferences?.pinnedProjects?.includes(projectKey)
                              && <Pin size={13} className="shrink-0 text-qn-muted" aria-label={t('已置顶')} />}
                          </div>
                          <WorkspaceProjectDetails id={detailsId} targetId={project.targetId} target={target} threads={threads} />
                        </button>
                        <ProjectThreadCount name={project.name} count={threads.length} expanded={expanded} controls={listId}
                          onToggle={toggleProject} />
                        {(target || allowCached) && <NewSessionButton project={project} iconOnly className="qn-list-action qn-new-session" />}
                        <ProjectTools project={project} compact sortable={canSortGroups && groups.length > 1} />
                      </div>
                      <div id={listId} hidden={!expanded}>
                        {expanded && <WorkspaceThreadList project={project} threads={threads} searching={searching}
                          onOpen={(thread) => void openWorkspaceThread(thread, project)} />}
                      </div>
                    </section>
                  }}
                </SortableList>
              ) : (
                <Empty>
                  <p>{query ? t('没有匹配的对话。') : t('还没有最近访问的对话。选一个项目，就能开始聊。')}</p>
                  <button type="button" className="qn-empty-action qn-pressable" onClick={() => { setQuery(''); setTab('projects') }}>{t('选择项目')}</button>
                </Empty>
              )
            ) : (
              projectGroups.length ? projectGroups.map(({ targetId, target, rows }) => (
                <section key={targetId} className="qn-workspace-group">
                  <div className="qn-group-heading">
                    {target?.kind === 'local'
                      ? <Folder size={18} strokeWidth={1.75} className="qn-group-icon" aria-hidden />
                      : <Cloud size={18} strokeWidth={1.75} className="qn-group-icon" data-kind={target?.kind} aria-hidden />}
                    <h2 className="ml-1.5 min-w-0 flex-1 truncate"><ProjectOrigin target={target} /></h2>
                    <span className="qn-group-count px-3">{rows.length}</span>
                  </div>
                  <SortableList items={rows} itemKey={(project) => project.id} disabled={searching || !desktopId}
                    label={t('{name} 的项目', { name: target?.name ?? t('离线主机') })} onMove={(from, to) => desktopId && placeWorkspaceProject(desktopId, rows, from, to)}>
                    {(project) => <WorkspaceProjectRow project={project} target={target} sortable={!searching && rows.length > 1} allowCached={allowCached}
                      onOpen={() => void showWorkspaceProject(project)} />}
                  </SortableList>
                </section>
              )) : (
                <Empty>
                  {searching ? t('没有匹配的项目。') : activeProjectTarget === null ? t('还没有项目。点「管理目标与项目」，选一台电脑，再添加项目文件夹。') : t('此连接下暂无项目。')}
                </Empty>
              )
            )}
            {(!isSessions || groups.length > 0) && (
              <button type="button" className="qn-text-action" onClick={isSessions ? () => { setQuery(''); setTab('projects') } : showTargets}>
                {isSessions ? t('从其他项目打开对话') : t('管理目标与项目')}<ChevronRight size={15} aria-hidden />
              </button>
            )}
          </div>
        </>
      )}
    </PullToRefresh>
  )
}
