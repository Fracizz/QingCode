import { t } from '@qn/codex-client'
import { ChartColumn, Check, ChevronDown, ChevronRight, Cloud, Ellipsis, Folder, MessageCircleMore, Monitor, Pin, RotateCw } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useMobilePreferences } from '../mobilePreferences'
import { pageName } from '../names'
import { useApp } from '../store'
import { toast } from '../toast'
import type { Project, Target } from '../types'
import {
  filterProjects,
  applyGroupOrder,
  groupWorkspaceThreads,
  isWorkspaceTabDoubleTap,
  openWorkspaceThread,
  orderWorkspaceProjects,
  pinnedFirst,
  placeWorkspaceGroup,
  placeWorkspaceProject,
  placeWorkspaceThread,
  setWorkspaceActivityPriority,
  displayPath,
  showWorkspaceProject,
  stickyGroupOrder,
  useWorkspace,
  useWorkspacePreferences,
  visibleWorkspaceThreads,
  workspaceGroupKey,
  workspaceProjectKey,
  workspaceThreadKey,
  type WorkspaceTab,
  type WorkspaceThread,
  toggleProjectCollapse,
} from '../workspace'
import { Dialog, Empty, Loading, Note } from './ui'
import { NewSessionButton } from './NewSessionButton'
import { ProjectTools } from './ProjectTools'
import { PullToRefresh } from './PullToRefresh'
import { SearchField } from './SearchField'
import { SortableList } from './SortableList'
import { ThreadListToggle } from './ThreadListToggle'
import { WorkspaceThreadRow } from './WorkspaceThreadRow'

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

export function ProjectOrigin({ target }: { target?: Target }) {
  const name = target?.kind === 'ssh' ? t('远端 · {name}', { name: target.name })
    : target?.kind === 'direct' ? t('直连 · {name}', { name: target.name }) : target?.name ?? t('目标已移除')
  return <span className="qn-origin" title={target?.kind === 'local' ? undefined : target?.host}>{name}</span>
}

/** 会话分组标题里的来源小标签（rust 版样式）：远端与直连带上主机地址，同名项目也能分清在哪台机器。远端靠颜色区分，只显示地址。 */
function SourceTag({ target }: { target?: Target }) {
  if (!target) return <span className="qn-source-tag">{t('目标已移除')}</span>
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

// 首字母头像与电脑版项目树一致：同样的取色算法和尺寸，同一项目在两端颜色相同。
const INITIAL_COLORS = [
  'bg-qn-avatar-1', 'bg-qn-avatar-2', 'bg-qn-avatar-3', 'bg-qn-avatar-4',
  'bg-qn-avatar-5', 'bg-qn-avatar-6', 'bg-qn-avatar-7', 'bg-qn-avatar-8',
]

function ProjectInitial({ name }: { name: string }) {
  const ch = (Array.from(name.replace(/^[^\p{L}\p{N}]+/u, ''))[0] ?? Array.from(name)[0] ?? '?').toUpperCase()
  let hash = 0
  for (const c of name) hash = (hash * 31 + c.codePointAt(0)!) | 0
  const color = INITIAL_COLORS[Math.abs(hash) % INITIAL_COLORS.length]
  // 用 SVG 按字形几何居中：CSS 行盒按 ascent/descent 居中，大写字母会偏上。
  // 拉丁字母/数字以基线 + 约 0.36em 让大写字高居中；中日韩字符用 central 基线。
  const latin = /^[\p{Script=Latin}\p{N}]$/u.test(ch)
  return (
    <span aria-hidden className={`inline-flex size-[18px] shrink-0 rounded-md text-white ${color}`}>
      <svg width="18" height="18" viewBox="0 0 18 18" className="block">
        <text x="9" y={latin ? 13 : 9} textAnchor="middle" dominantBaseline={latin ? 'alphabetic' : 'central'}
          fontSize="11" fontWeight="600" fill="currentColor">
          {ch}
        </text>
      </svg>
    </span>
  )
}

export function WorkspaceProjectRow({ project, target, onOpen, sortable = false }: {
  project: Project
  target?: Target
  onOpen: () => void
  sortable?: boolean
}) {
  return (
    <div className="qn-row qn-list-row">
      <button type="button" className="qn-row-trigger" onClick={onOpen} disabled={!target}>
        <span className="qn-row-copy">
          <span className="qn-list-primary qn-clamp-2" title={project.name}>{project.name}</span>
          <span className="qn-subtitle qn-mono block" title={project.path}>{displayPath(project.path)}</span>
        </span>
      </button>
      {target && <NewSessionButton project={project} iconOnly className="qn-list-action qn-new-session" />}
      <ProjectTools project={project} compact sortable={sortable} />
    </div>
  )
}

function WorkspaceThreadList({ project, threads, searching, onOpen }: {
  project: Project
  threads: WorkspaceThread[]
  searching: boolean
  onOpen: (thread: WorkspaceThread) => void
}) {
  const desktopId = useApp((s) => s.activeId)
  const previewCount = useMobilePreferences((state) => state.sessionPreviewCount)
  const [expanded, setExpanded] = useState(false)
  const shown = searching || expanded ? threads : threads.slice(0, previewCount)
  const remaining = threads.length - previewCount
  const label = expanded ? t('收起') : t('显示更多（{count} 条）', { count: remaining })

  return (
    <div className="qn-list-group qn-list-plain">
      {/* 长按拖动排序；收起时只排前几条，序号与完整列表一致，保存时按完整列表算。 */}
      <SortableList items={shown} itemKey={workspaceThreadKey} disabled={searching || !desktopId} className=""
        label={t('{name} 的对话', { name: project.name })}
        onMove={(from, to) => { if (desktopId) placeWorkspaceThread(desktopId, project, threads, from, to) }}>
        {(thread) => <WorkspaceThreadRow thread={thread} onOpen={() => onOpen(thread)} />}
      </SortableList>
      {!searching && remaining > 0 && (
        <button type="button" className="qn-session-more qn-pressable" aria-label={`${label} · ${project.name}`}
          aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
          {label}<ChevronDown size={16} aria-hidden />
        </button>
      )}
    </div>
  )
}

export function WorkspaceHome() {
  const tab = useWorkspace((s) => s.tab)
  const setTab = useWorkspace((s) => s.setTab)
  const desktopId = useApp((s) => s.activeId)
  const archived = useApp((s) => s.archivedThreads)
  const connected = useApp((s) => s.eventsConnected)
  const repairReason = useApp((s) => s.activeId ? s.needsRepair[s.activeId] : undefined)
  const beginRepair = useApp((s) => s.beginRepair)
  const targets = useApp((s) => s.targets)
  const loadTargets = useApp((s) => s.loadTargets)
  const loadProjects = useWorkspace((s) => s.loadProjects)
  const projectList = useWorkspace((s) => desktopId ? s.projects[desktopId] : undefined)
  const threadList = useWorkspace((s) => desktopId ? s.threads[desktopId] : undefined) ?? emptyThreads
  const activityPriority = useWorkspace((s) => desktopId ? s.activityPriority[desktopId] : undefined)
  const [query, setQuery] = useState('')
  const [threadListExpanded, setThreadListExpanded] = useState(true)
  const threadListId = useId()
  const [projectTargetId, setProjectTargetId] = useState<string | null>(null)
  const [projectFilterOpen, setProjectFilterOpen] = useState(false)
  const preferences = useWorkspacePreferences()
  const selectedProjectTarget = targets.find((target) => target.id === projectTargetId)
  const activeProjectTarget = selectedProjectTarget?.id ?? null
  const projects = projectList?.items ?? emptyProjects
  const projectGroups = useMemo(() => {
    const matched = filterProjects(projects, targets, query, activeProjectTarget)
    return targets.map((target) => ({ target, rows: pinnedFirst(orderWorkspaceProjects(matched.filter((item) => item.targetId === target.id),
      preferences?.projectOrders[target.id]), preferences?.pinnedProjects, workspaceProjectKey) }))
      .filter(({ rows }) => rows.length > 0)
  }, [projects, targets, query, activeProjectTarget, preferences])
  // 会话按创建时间固定排序，运行状态和新结果不再触发重排。
  const freshGroups = useMemo(() =>
    groupWorkspaceThreads(visibleWorkspaceThreads(threadList, desktopId, archived), projects, query, preferences),
  [threadList, desktopId, archived, projects, query, preferences])
  // 项目分组位置固定：只有新项目插到最前，已有项目不随会话状态重排。
  const baseOrder = useMemo(() => {
    const key = desktopId ?? ''
    const next = stickyGroupOrder(freshGroups.map(workspaceGroupKey), projectGroupOrders.get(key) ?? [])
    projectGroupOrders.set(key, next)
    // 拖动保存过的顺序优先，之后新出现的项目仍插到最前。
    return preferences?.groupOrder ? stickyGroupOrder(next, preferences.groupOrder) : next
  }, [freshGroups, desktopId, preferences])
  // 同一活动时间保留固定顺序，手动置顶始终在最前面。
  const groups = useMemo(() => {
    const order = activityPriority
      ? [...baseOrder].sort((a, b) => (activityPriority.get(b) ?? -1) - (activityPriority.get(a) ?? -1))
      : baseOrder
    return applyGroupOrder(freshGroups, pinnedFirst(order, preferences?.pinnedProjects, (item) => item))
  }, [freshGroups, baseOrder, activityPriority, preferences])

  const refresh = useCallback(async () => {
    if (desktopId) await Promise.all([loadTargets(), loadProjects(desktopId)])
  }, [desktopId, loadTargets, loadProjects])

  useEffect(() => { if (connected) void refresh() }, [connected, tab, refresh])

  const isSessions = tab === 'sessions'
  const searching = query.trim().length > 0
  const canSortGroups = !searching && !!desktopId && !activityPriority
  const pinnedGroupCount = groups.filter((group) => preferences?.pinnedProjects?.includes(workspaceGroupKey(group))).length
  const threadCount = groups.reduce((sum, group) => sum + group.threads.length, 0)
  const projectCount = projectGroups.reduce((sum, group) => sum + group.rows.length, 0)
  const toggleThreadList = () => {
    setThreadListExpanded(!threadListExpanded)
    toast(threadListExpanded ? t('已收起对话列表') : t('已展开对话列表'), { key: 'workspace-thread-list' })
  }
  const pullRefresh = async () => {
    await refresh()
    if (desktopId && isSessions && activityPriority && useApp.getState().activeId === desktopId
      && useApp.getState().page === 'workspace' && useWorkspace.getState().tab === 'sessions'
      && useWorkspace.getState().activityPriority[desktopId] === activityPriority) {
      setWorkspaceActivityPriority(desktopId, true)
    }
  }
  const showTargets = () => {
    useApp.getState().cancelPendingNavigation()
    useApp.setState({ page: 'targets', targetsReturnPage: 'workspace' })
  }
  return (
    <PullToRefresh className="qn-body qn-scroll qn-workspace qn-workspace-home"
      label={pageName(isSessions ? 'sessions' : 'projects')} disabled={!desktopId || projectList?.loading} onRefresh={pullRefresh}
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
            {desktopId && <div className="qn-segment qn-workspace-sort" role="group" aria-label={t('项目排序')}>
              <button type="button" aria-pressed={!activityPriority}
                onClick={() => { if (activityPriority) setWorkspaceActivityPriority(desktopId, false) }}>{t('固定顺序')}</button>
              <button type="button" aria-pressed={!!activityPriority}
                onClick={() => { if (!activityPriority) setWorkspaceActivityPriority(desktopId, true) }}>{t('活动优先')}</button>
            </div>}
          </div>}
          <div id={isSessions ? threadListId : undefined} className={isSessions && !threadListExpanded ? 'hidden' : 'contents'}>
            <SearchField label={isSessions ? t('搜索对话或项目') : t('搜索项目、主机或路径')} query={query} onChange={setQuery} />
            {isSessions && activityPriority && <p className="mx-1 mb-2 text-[13px] text-qn-muted">
              {t('运行中、待审批、待回答或有未读结果的项目按最近活动时间优先显示。下拉刷新更新顺序。')}
            </p>}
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
                  <Dialog title={t('按主机筛选项目')} onClose={() => setProjectFilterOpen(false)}>
                    <div className="qn-sheet-options gap-0.5">
                      {[null, ...targets].map((target) => {
                        const id = target?.id ?? null
                        const selected = id === activeProjectTarget
                        return (
                          <button type="button" key={id === null ? 'all' : `target:${id}`}
                            className="qn-row qn-project-filter-option" aria-pressed={selected}
                            onClick={() => { setProjectTargetId(id); setProjectFilterOpen(false) }}>
                            <ProjectHostLabel target={target} />
                            <Check size={16} className={`shrink-0 text-qn-accent${selected ? '' : ' invisible'}`} aria-hidden />
                          </button>
                        )
                      })}
                    </div>
                  </Dialog>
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
                    const listId = `${threadListId}-${encodeURIComponent(projectKey)}`
                    const detailsId = `${listId}-details`
                    const target = targets.find((item) => item.id === project.targetId)
                    return <section className="qn-workspace-group">
                      <div className="qn-group-heading">
                        <button type="button" className="qn-group-title" onClick={() => void showWorkspaceProject(project)}
                          aria-label={t('进入 {name} 项目的对话', { name: project.name })} aria-describedby={detailsId}>
                          <ProjectInitial name={project.name} />
                          <div className="flex min-w-0 items-center gap-1.5">
                            <h2 className="min-w-0 truncate">{project.name}</h2>
                            {preferences?.pinnedProjects?.includes(projectKey)
                              && <Pin size={13} className="shrink-0 text-qn-muted" aria-label={t('已置顶')} />}
                          </div>
                          <div id={detailsId} className="qn-group-title-details">
                            <SourceTag target={target} />
                          </div>
                        </button>
                        {/* 搜索时始终显示匹配的对话，计数仍显示在原位置。 */}
                        {!searching && desktopId ? (
                          <button type="button" className="qn-project-thread-count qn-group-count qn-project-thread-toggle"
                            aria-label={t('{name}，{count} 条对话', { name: project.name, count: threads.length })}
                            aria-controls={listId} aria-expanded={expanded} onClick={() => toggleProjectCollapse(desktopId, project)}>
                            {threads.length}<ChevronDown size={16} aria-hidden />
                          </button>
                        ) : (
                          <span className="qn-project-thread-count qn-group-count">
                            <span aria-hidden>{threads.length}</span>
                            <span className="sr-only">{t('{count} 条对话', { count: threads.length })}</span>
                          </span>
                        )}
                        {target && <NewSessionButton project={project} iconOnly className="qn-list-action qn-new-session" />}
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
                  <p>{query ? t('没有匹配的对话。') : t('还没有最近访问的对话。')}</p>
                  <button type="button" className="qn-empty-action qn-pressable" onClick={() => { setQuery(''); setTab('projects') }}>{t('选择项目')}</button>
                </Empty>
              )
            ) : (
              projectGroups.length ? projectGroups.map(({ target, rows }) => (
                <section key={target.id} className="qn-workspace-group">
                  <div className="qn-group-heading">
                    {target.kind === 'local'
                      ? <Folder size={18} strokeWidth={1.75} className="qn-group-icon" aria-hidden />
                      : <Cloud size={18} strokeWidth={1.75} className="qn-group-icon" data-kind={target.kind} aria-hidden />}
                    <h2 className="ml-1.5 min-w-0 flex-1 truncate"><ProjectOrigin target={target} /></h2>
                    <span className="qn-group-count px-3">{rows.length}</span>
                  </div>
                  <SortableList items={rows} itemKey={(project) => project.id} disabled={searching || !desktopId}
                    label={t('{name} 的项目', { name: target.name })} onMove={(from, to) => desktopId && placeWorkspaceProject(desktopId, rows, from, to)}>
                    {(project) => <WorkspaceProjectRow project={project} target={target} sortable={!searching && rows.length > 1}
                      onOpen={() => void showWorkspaceProject(project)} />}
                  </SortableList>
                </section>
              )) : (
                <Empty>
                  {searching ? t('没有匹配的项目。') : activeProjectTarget === null ? t('在目标中选择或添加项目。') : t('此连接下暂无项目。')}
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
