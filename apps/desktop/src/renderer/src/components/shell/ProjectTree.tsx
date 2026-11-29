import { useEffect, useId, useMemo, useRef, useState, type ComponentProps, type DragEvent, type KeyboardEvent } from 'react'
import { ChevronDown, ChevronRight, ChevronsDownUp, ChevronUp, Copy, Ellipsis, EyeOff, FolderPlus, ListChecks, Pencil, Pin, PinOff, ShieldCheck, ShieldOff, SquarePen, Unplug, Wifi, X } from 'lucide-react'
import { t } from '@qn/codex-client'
import { useShallow } from 'zustand/react/shallow'
import { ManageThreadsDialog } from '../../features/thread-management/ManageThreadsDialog'
import { useSettings } from '../../features/settings/settingsStore'
import { copyText } from '../../lib/clipboard'
import type { Project, Target, TargetState } from '../../../../shared/backendApi'
import { sessionKey } from '../../lib/agents'
import { isTargetActive, targetDotClass, targetStateLabel } from '../../lib/targetStatus'
import { applyThreadPrefs } from '../../lib/threadPrefs'
import { activeFirst, isThreadInProgress, threadKey, type ThreadSummary } from '../../lib/threads'
import { pendingDraftFor, threadListFor, useCodex } from '../../store/codex'
import { projectListOf, useProjects, type ProjectPlacement } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { useThreadPrefs } from '../../store/threadPrefs'
import { useUi, type ThreadListReveal } from '../../store/ui'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from '../primitives'
import { StatusDot } from '../StatusDot'
import { targetDisplayName } from '../targetName'
import { ErrorNote, IconButton, Spinner } from '../ui'
import type { TargetActions } from './TargetSwitcher'
import { PendingThreadRow, ThreadRow } from './ThreadRow'

const noThreads: ThreadSummary[] = []
const PROJECT_DRAG_TYPE = 'application/x-qingcode-project'

type ProjectDrop = { id: string; placement: ProjectPlacement }
type SortProps = Pick<ComponentProps<'button'>, 'onDragStart' | 'onDragEnd' | 'onKeyDown'>
/** 侧栏散开时没有主机分组标题，主机级操作挂在每个项目行的菜单里。 */
type HostMenu = {
  targetId: string
  targetKind: Target['kind']
  actions: TargetActions
  onCollapseTarget: () => void
}

/**
 * 某个目标下的项目 → 会话两级树（参考 Codex 侧栏）：侧栏里每个铺开的目标各渲染一份。
 * 分组布局下挂在主机标题下；混排布局（传 mixed）不带标题，多份首尾相接成一个列表，
 * 此时项目行标注主机名，主机级操作放进项目菜单。
 * 每个展开的项目按自己的 cwd 读会话列表，可同时展开多个。
 */
export function ProjectTree({ target, onSelectTarget, mixed, activeSessionPaths }: {
  target: Target
  onSelectTarget: (id: string) => void
  mixed?: { actions: TargetActions; onCollapseTarget: () => void }
  activeSessionPaths?: ReadonlySet<string>
}) {
  const targetId = target.id
  const targetName = targetDisplayName(target)
  const targetState = useTargets((s) => s.states[targetId]?.state ?? 'idle')
  const { projects: allProjects, loading, error: projectError } = useProjects((s) => projectListOf(s, targetId))
  // 隐藏的项目不进侧栏，排序与拖放都按可见项目计算。
  const projects = useMemo(() => allProjects.filter((project) => !project.hidden), [allProjects])
  const hiddenCount = allProjects.length - projects.length
  const selectedId = useProjects((s) => (s.targetId === targetId ? s.selectedId : null))
  const load = useProjects((s) => s.load)
  const select = useProjects((s) => s.select)
  const collapsedIds = useProjects((s) => s.treeByTarget.get(targetId)?.collapsedIds)
  const setExpanded = useProjects((s) => s.setExpanded)
  const move = useProjects((s) => s.move)
  const pinned = useProjects((s) => s.pinned)
  const openPicker = useUi((s) => s.openDirectoryPicker)
  const reveal = useUi((s) => s.threadListReveal)
  const activeTarget = useTargets((s) => s.selectedId)
  const orderedProjects = activeSessionPaths ? activeFirst(projects, (project) => activeSessionPaths.has(project.path)) : projects

  const [draggedId, setDraggedId] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<ProjectDrop | null>(null)
  const treeId = useId()

  useEffect(() => {
    setDraggedId(null)
    setDropTarget(null)
    void load(targetId)
  }, [targetId, load])

  useEffect(() => {
    if (reveal?.targetId === targetId && (reveal.projectId !== selectedId || collapsedIds?.includes(reveal.projectId))) {
      useUi.getState().finishThreadListReveal(reveal)
    }
  }, [reveal, targetId, selectedId, collapsedIds])

  /** 切到项目所在目标（未连接时会发起连接），再打开项目。 */
  const activateProject = (project: Project) => {
    if (activeTarget !== targetId) onSelectTarget(targetId)
    if (project.id !== selectedId) void select(project)
  }

  const newDraftIn = (project: Project) => {
    // 先切到该项目再进入草稿态：会话在发第一条消息时才创建，不留空会话。
    activateProject(project)
    useCodex.getState().startDraft()
    setExpanded(project, true)
  }

  const clearDrag = () => {
    setDraggedId(null)
    setDropTarget(null)
  }

  const locateDrop = (event: DragEvent<HTMLDivElement>, id: string): ProjectDrop | null => {
    if (!draggedId || draggedId === id || !event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)
      || pinned.includes(draggedId) !== pinned.includes(id)) return null
    const rect = event.currentTarget.getBoundingClientRect()
    return { id, placement: event.clientY < rect.top + rect.height / 2 ? 'before' : 'after' }
  }

  return (
    <div className="qn-project-tree pb-1">
      {loading && projects.length === 0 && (
        <div className="space-y-1.5 px-2 py-1">
          {[0, 1].map((key) => (
            <div key={key} className="h-7 animate-pulse rounded-lg bg-qn-panel" />
          ))}
        </div>
      )}

      {!loading && allProjects.length === 0 && !projectError && (
        <button
          type="button"
          className="flex min-h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[length:var(--qn-project-detail-font-size)] leading-tight text-qn-muted hover:bg-qn-hover hover:text-qn-text"
          onClick={() => openPicker(targetId)}
        >
          <FolderPlus size={14} /> {mixed ? t('在 {name} 添加项目', { name: targetName }) : t('添加项目')}
        </button>
      )}

      {!loading && allProjects.length > 0 && projects.length === 0 && (
        <p className="px-2 py-1 text-[length:var(--qn-project-detail-font-size)] leading-tight text-qn-muted">
          {mixed ? t('{name} 的 {count} 个项目均已隐藏', { name: targetName, count: hiddenCount }) : t('{count} 个项目均已隐藏', { count: hiddenCount })}
        </p>
      )}

      {orderedProjects.map((project, index) => {
        const active = project.id === selectedId
        const expanded = !collapsedIds?.includes(project.id)
        const listId = `${treeId}-${project.id}`
        const isPinned = pinned.includes(project.id)
        const previous = projects[index - 1]
        const next = projects[index + 1]
        const canMoveUp = previous && pinned.includes(previous.id) === isPinned
        const canMoveDown = next && pinned.includes(next.id) === isPinned
        const sortProps: SortProps | undefined = !activeSessionPaths && (canMoveUp || canMoveDown) ? {
          onDragStart: (event) => {
            event.dataTransfer.effectAllowed = 'move'
            event.dataTransfer.setData(PROJECT_DRAG_TYPE, project.id)
            setDraggedId(project.id)
          },
          onDragEnd: clearDrag,
          onKeyDown: (event) => {
            if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
            if (event.key === 'ArrowUp' && canMoveUp) {
              event.preventDefault()
              move(project.id, previous.id, 'before')
            } else if (event.key === 'ArrowDown' && canMoveDown) {
              event.preventDefault()
              move(project.id, next.id, 'after')
            }
          },
        } : undefined
        const indicator = dropTarget?.id === project.id ? dropTarget.placement : null
        return (
          <div
            key={project.id}
            className={`relative${index > 0 ? ' mt-2' : ''}${draggedId === project.id ? ' opacity-50' : ''}`}
            onDragOver={(event) => {
              const target = locateDrop(event, project.id)
              if (target) {
                event.preventDefault()
                event.dataTransfer.dropEffect = 'move'
              }
              setDropTarget((current) => current?.id === target?.id && current?.placement === target?.placement ? current : target)
            }}
            onDragLeave={(event) => {
              if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
              setDropTarget((current) => current?.id === project.id ? null : current)
            }}
            onDrop={(event) => {
              const target = locateDrop(event, project.id)
              if (target && draggedId && event.dataTransfer.getData(PROJECT_DRAG_TYPE) === draggedId) {
                event.preventDefault()
                move(draggedId, target.id, target.placement)
                clearDrag()
              }
            }}
          >
            {indicator && (
              <div aria-hidden className={`pointer-events-none absolute inset-x-0 z-10 h-0.5 rounded-full bg-qn-accent ${indicator === 'before' ? 'top-0' : 'bottom-0'}`} />
            )}
            <ProjectRow
              project={project}
              targetName={targetName}
              targetState={targetState}
              active={active}
              expanded={expanded}
              listId={listId}
              hasActiveSessions={!expanded && activeSessionPaths?.has(project.path)}
              onOpen={() => {
                activateProject(project)
                setExpanded(project, true)
              }}
              onToggle={() => setExpanded(project, !expanded)}
              onNewDraft={() => newDraftIn(project)}
              sortProps={sortProps}
              host={mixed && { targetId, targetKind: target.kind, ...mixed }}
            />
            <div id={listId} hidden={!expanded}>
              {expanded && (
                <ThreadList
                  project={project}
                  active={active}
                  runningFirst={activeSessionPaths !== undefined}
                  reveal={reveal?.targetId === targetId && reveal.projectId === project.id ? reveal : null}
                  onActivate={() => activateProject(project)}
                  onNewDraft={() => newDraftIn(project)}
                />
              )}
            </div>
          </div>
        )
      })}

      <ErrorNote message={projectError} variant="compact" className="mx-1 mt-1" onRetry={() => void load(targetId)} />
    </div>
  )
}

function ProjectRow({
  project,
  targetName,
  targetState,
  active,
  expanded,
  listId,
  hasActiveSessions,
  onOpen,
  onToggle,
  onNewDraft,
  sortProps,
  host,
}: {
  project: Project
  targetName: string
  targetState: TargetState
  active: boolean
  expanded: boolean
  listId: string
  hasActiveSessions?: boolean
  onOpen: () => void
  onToggle: () => void
  onNewDraft: () => void
  sortProps?: SortProps
  host?: HostMenu | undefined
}) {
  const openPicker = useUi((s) => s.openDirectoryPicker)
  const collapseAll = useProjects((s) => s.collapseAll)
  const targetActive = isTargetActive(targetState)
  const pinned = useProjects((s) => s.pinned.includes(project.id))
  const togglePin = useProjects((s) => s.togglePin)
  const rename = useProjects((s) => s.rename)
  const setTrusted = useProjects((s) => s.setTrusted)
  const remove = useProjects((s) => s.remove)
  const setHidden = useProjects((s) => s.setHidden)
  const [menuOpen, setMenuOpen] = useState(false)
  const [manageThreadsOpen, setManageThreadsOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(project.name)
  const inputRef = useRef<HTMLInputElement>(null)
  const projectButtonRef = useRef<HTMLButtonElement>(null)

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
      <div className="flex min-h-8 items-center gap-(--qn-tree-row-inset) pl-(--qn-tree-row-inset) pr-1">
        <ProjectInitial name={project.name} />
        <input
          ref={inputRef}
          value={draft}
          aria-label={t('项目名称')}
          className="qn-input min-h-7 min-w-0 flex-1 px-1.5 py-0 text-[length:var(--qn-project-detail-font-size)] leading-tight"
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

  return (
    <div
      className={`group/project flex min-h-8 items-center gap-(--qn-tree-row-inset) rounded-lg pl-(--qn-tree-row-inset) pr-2 text-[length:var(--qn-project-font-size)] leading-tight hover:bg-qn-hover has-focus-visible:bg-qn-hover ${
        active ? 'text-qn-text' : 'text-qn-muted'
      } ${menuOpen ? 'bg-qn-hover' : ''}`}
    >
      <button
        type="button"
        className="flex w-(--qn-tree-icon-size) shrink-0 cursor-pointer items-center justify-center self-stretch rounded-md text-qn-muted outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
        aria-label={expanded ? t('收起 {name} 的对话', { name: project.name }) : t('展开 {name} 的对话', { name: project.name })}
        aria-controls={listId}
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <span className="flex group-hover/project:hidden group-has-focus-visible/project:hidden" aria-hidden>
          <ProjectInitial name={project.name} />
        </span>
        <span className="hidden group-hover/project:block group-has-focus-visible/project:block" aria-hidden>
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </span>
      </button>
      <button
        ref={projectButtonRef}
        type="button"
        className="group flex min-w-0 flex-1 cursor-pointer items-center gap-(--qn-tree-row-inset) self-stretch rounded-md py-px text-left outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
        aria-keyshortcuts={sortProps ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
        draggable={Boolean(sortProps)}
        onClick={onOpen}
        {...sortProps}
      >
        <span className="min-w-0 flex-1 truncate" title={project.name}>{project.name}</span>
        {hasActiveSessions && <StatusDot className="bg-qn-brand" title={t('有活动对话')} />}
        {pinned && <Pin size={11} className="shrink-0 text-qn-dim" aria-label={t('已置顶')} />}
        {sortProps && (
          <span title={t('拖动排序，或按 Alt+↑ / Alt+↓ 移动')} className="hidden h-7 w-5 shrink-0 items-center justify-center text-qn-muted group-focus-visible:flex group-hover:flex">
            <DragHandleIcon />
          </span>
        )}
      </button>
      {host && <span
        className={`max-w-[36%] min-w-0 shrink-0 items-center gap-1.5 text-[length:var(--qn-sidebar-list-detail-font-size)] text-qn-muted group-hover/project:hidden group-has-focus-visible/project:hidden ${menuOpen ? 'hidden' : 'flex'}`}
        title={`${targetName} · ${targetStateLabel[targetState]}`}
      >
        <span className="truncate">{targetName}</span>
        <StatusDot className={targetDotClass[targetState]} />
        <span className="sr-only">{targetStateLabel[targetState]}</span>
      </span>}
      <span className={`shrink-0 items-center group-hover/project:flex group-has-focus-visible/project:flex ${menuOpen ? 'flex' : 'hidden'}`}>
        <Menu open={menuOpen} onOpenChange={setMenuOpen}>
          <MenuTrigger asChild>
            <button
              type="button"
              aria-label={t('更多操作')}
              className="flex h-7 w-7 items-center justify-center rounded-md text-qn-muted outline-none hover:bg-qn-hover hover:text-qn-text focus-visible:ring-1 focus-visible:ring-qn-outline-hover data-[state=open]:text-qn-text"
            >
              <Ellipsis size={15} />
            </button>
          </MenuTrigger>
          <MenuContent align="start" className="min-w-52" onKeyDown={shortcut} onCloseAutoFocus={(event) => {
            if (manageThreadsOpen) event.preventDefault()
          }}>
            <MenuItem icon={expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />} onSelect={onToggle}>
              {expanded ? t('收起') : t('展开')}
            </MenuItem>
            <MenuItem icon={<ListChecks size={14} />} onSelect={() => setManageThreadsOpen(true)}>
              {t('批量管理')}
            </MenuItem>
            <MenuItem icon={pinned ? <PinOff size={14} /> : <Pin size={14} />} hint="P" onSelect={() => togglePin(project.id)}>
              {pinned ? t('取消置顶') : t('置顶')}
            </MenuItem>
            <MenuItem icon={<Pencil size={14} />} hint="E" onSelect={beginRename}>
              {t('重命名')}
            </MenuItem>
            <MenuItem icon={<Copy size={14} />} hint="C" onSelect={copyPath}>
              {t('复制路径')}
            </MenuItem>
            <MenuItem
              icon={project.trusted ? <ShieldOff size={14} /> : <ShieldCheck size={14} />}
              title={t('未信任的项目不能启动运行配置，Agent 只能用默认权限')}
              onSelect={() => void setTrusted(project, !project.trusted)}
            >
              {project.trusted ? t('取消信任') : t('信任项目')}
            </MenuItem>
            <MenuSeparator />
            <MenuItem icon={<EyeOff size={14} />} title={t('可在项目管理中恢复显示')} onSelect={() => void setHidden(project, true)}>
              {t('隐藏项目')}
            </MenuItem>
            <MenuItem icon={<X size={14} />} title={t('不删除磁盘文件')} onSelect={() => void remove(project.id)}>
              {t('移除项目')}
            </MenuItem>
            {host && <>
            <MenuSeparator />
            <MenuLabel className="truncate">{targetName}</MenuLabel>
            {!targetActive && (
              <MenuItem icon={<Wifi size={14} />} onSelect={() => host.actions.onConnect(host.targetId)}>
                {t('连接')}
              </MenuItem>
            )}
            {targetActive && host.targetKind !== 'local' && (
              <MenuItem icon={<Unplug size={14} />} onSelect={() => host.actions.onDisconnect(host.targetId)}>
                {t('断开')}
              </MenuItem>
            )}
            <MenuItem icon={<FolderPlus size={14} />} onSelect={() => openPicker(host.targetId)}>
              {t('添加项目')}
            </MenuItem>
            <MenuItem icon={<ChevronsDownUp size={14} />} onSelect={() => void collapseAll(host.targetId)}>
              {t('收起全部对话')}
            </MenuItem>
            <MenuItem icon={<ChevronUp size={14} />} onSelect={host.onCollapseTarget}>
              {t('折叠此主机')}
            </MenuItem>
            </>}
          </MenuContent>
        </Menu>
        <IconButton label={t('在此项目新建对话')} className="h-7 w-7" onClick={onNewDraft}>
          <SquarePen size={14} />
        </IconButton>
      </span>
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

// 首字母头像配色：按项目名哈希取色，保证同名项目颜色稳定。
// 实色底 + 白字，比半透明底更像分组标签。
const INITIAL_COLORS = [
  'bg-qn-avatar-1',
  'bg-qn-avatar-2',
  'bg-qn-avatar-3',
  'bg-qn-avatar-4',
  'bg-qn-avatar-5',
  'bg-qn-avatar-6',
  'bg-qn-avatar-7',
  'bg-qn-avatar-8',
]

function ProjectInitial({ name }: { name: string }) {
  const ch = (Array.from(name.replace(/^[^\p{L}\p{N}]+/u, ''))[0] ?? Array.from(name)[0] ?? '?').toUpperCase()
  let hash = 0
  for (const c of name) hash = (hash * 31 + c.codePointAt(0)!) | 0
  const color = INITIAL_COLORS[Math.abs(hash) % INITIAL_COLORS.length]
  // 用 SVG 按字形几何居中：CSS 行盒按 ascent/descent 居中，Segoe UI 的大写字母会明显偏上。
  // 拉丁字母/数字以基线 + 约 0.36em 让大写字高居中；中日韩字符用 central 基线。
  const latin = /^[\p{Script=Latin}\p{N}]$/u.test(ch)
  return (
    <span aria-hidden className={`inline-flex size-(--qn-tree-icon-size) shrink-0 rounded-md text-white ${color}`}>
      <svg width="18" height="18" viewBox="0 0 18 18" className="block">
        <text
          x="9"
          y={latin ? 13 : 9}
          textAnchor="middle"
          dominantBaseline={latin ? 'alphabetic' : 'central'}
          fontSize="11"
          fontWeight="600"
          fill="currentColor"
        >
          {ch}
        </text>
      </svg>
    </span>
  )
}

function ThreadList({ project, active, runningFirst, reveal, onActivate, onNewDraft }: {
  project: Project
  active: boolean
  runningFirst: boolean
  reveal: ThreadListReveal | null
  onActivate: () => void
  onNewDraft: () => void
}) {
  const { targetId, path: cwd } = project
  const ready = useTargets((s) => s.states[targetId]?.state === 'ready')
  const list = useCodex((s) => threadListFor(s, targetId, cwd))
  const threadsLoading = list?.loading ?? ready
  const threadsError = list?.error
  const currentKey = useCodex((s) => active && s.currentTargetId === targetId && s.currentCwd === cwd && s.currentThreadId
    ? threadKey(s.currentAgent, s.currentThreadId) : null)
  // 只取打开错误这一项：订阅整个 sessions 会让每个流式增量都重渲染整棵会话树。
  const openError = useCodex((s) => active ? s.sessions[sessionKey(targetId, s.currentAgent)]?.openError ?? null : null)
  const refreshThreads = useCodex((s) => s.refreshThreads)
  const pendingDraft = useCodex((s) => pendingDraftFor(s, targetId, cwd))
  const previewCount = useSettings((s) => s.settings.general.sessionPreviewCount)
  const [showAll, setShowAll] = useState(false)
  const prefs = useThreadPrefs((s) => s.byTarget[targetId])
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (ready && !threadListFor(useCodex.getState(), targetId, cwd)?.loading) {
      void refreshThreads({ targetId, cwd })
    }
  }, [ready, refreshThreads, targetId, cwd])

  const rawThreads = list?.threads ?? noThreads
  // 本地偏好：置顶在前、隐藏本地归档、套用本地名称。
  const defaultThreads = useMemo(() => applyThreadPrefs(rawThreads, prefs), [rawThreads, prefs])
  const activeThreads = useCodex(useShallow((s) => {
    if (!runningFirst || !ready) return null
    return new Set(defaultThreads.filter((thread) =>
      isThreadInProgress(thread, s.sessions[sessionKey(targetId, thread.agent)]?.state.threads[thread.id]),
    ))
  }))
  const threads = useMemo(() =>
    activeThreads?.size ? activeFirst(defaultThreads, (thread) => activeThreads.has(thread)) : defaultThreads,
  [activeThreads, defaultThreads])

  const currentIndex = currentKey ? threads.findIndex((thread) => threadKey(thread.agent, thread.id) === currentKey) : -1
  const remaining = threads.length - previewCount
  const shown = showAll ? threads : threads.slice(0, previewCount)
  // 当前对话较旧时占用预览的最后一个位置，保留定位且不超出条数。
  if (!showAll && currentIndex >= previewCount) shown[previewCount - 1] = threads[currentIndex]!
  const moreLabel = showAll ? t('收起') : t('显示更多（{count} 条）', { count: remaining })

  useEffect(() => {
    if (!reveal) return
    const finish = useUi.getState().finishThreadListReveal
    if (!active || reveal.threadKey !== currentKey) {
      finish(reveal)
      return
    }
    const container = listRef.current
    if (!container) return
    const row = currentKey ? container.querySelector<HTMLButtonElement>('button[aria-current="true"]') : null
    // 展开项目时列表可能刚开始加载，等会话行出现后再定位。
    if (currentKey && !row && threadListFor(useCodex.getState(), targetId, cwd)?.loading) return
    const element = row ?? container
    element.focus({ preventScroll: true })
    element.scrollIntoView({ block: row ? 'nearest' : 'start', inline: 'nearest' })
    finish(reveal)
  }, [reveal, active, currentKey, threads, threadsLoading, targetId, cwd])

  return (
    <div ref={listRef} role="group" aria-label={t('{name}对话列表', { name: project.name })} tabIndex={-1} className="flex flex-col gap-0.5 pt-0.5 pb-1.5">
      {pendingDraft && <PendingThreadRow title={pendingDraft.title} />}

      {threadsLoading && threads.length === 0 && !pendingDraft && (
        <div className="py-1.5 pl-(--qn-tree-title-start)">
          <Spinner label={t('加载对话…')} />
        </div>
      )}

      {list && !threadsLoading && threads.length === 0 && !threadsError && !pendingDraft && (
        <button
          type="button"
          className="flex min-h-8 w-full items-center rounded-lg py-0.5 pl-(--qn-tree-title-start) text-left text-[length:var(--qn-session-font-size)] leading-tight text-qn-muted hover:bg-qn-hover hover:text-qn-text"
          onClick={onNewDraft}
        >
          {t('暂无对话，开始一个')}
        </button>
      )}

      {shown.map((thread) => {
        const key = threadKey(thread.agent, thread.id)
        return (
          <ThreadRow
            key={key}
            thread={thread}
            targetId={targetId}
            current={key === currentKey}
            onActivate={onActivate}
          />
        )
      })}

      {remaining > 0 && (
        <button
          type="button"
          className="min-h-7 w-full rounded-lg py-0.5 pl-(--qn-tree-title-start) text-left text-[length:var(--qn-session-detail-font-size)] leading-tight text-qn-muted hover:bg-qn-hover hover:text-qn-text"
          aria-expanded={showAll}
          aria-label={`${moreLabel} · ${project.name}`}
          onClick={() => setShowAll((value) => !value)}
        >
          {moreLabel}
        </button>
      )}

      {/* 打开失败的原因已在对话区横幅展示，这里只在两者不同时补充。 */}
      {threadsError && threadsError !== openError && (
        <ErrorNote
          message={threadsError}
          variant="compact"
          className="mx-1 mt-1"
          retryIcon
          onRetry={() => void refreshThreads({ targetId, cwd })}
        />
      )}
      {threadsError && threadsError === openError && (
        <div className="py-1 pl-(--qn-tree-title-start) text-[length:var(--qn-session-detail-font-size)] leading-tight text-qn-muted">{t('对话列表不可用')}</div>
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
