import { useEffect, useRef, useState, type DragEvent } from 'react'
import { Clock, Eye, EyeOff, GripVertical, ListChecks, Monitor, Pin, Server, Trash2, Zap } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { Project, Target } from '../../../../shared/backendApi'
import { useShallow } from 'zustand/react/shallow'
import { Segmented } from '../../features/settings/fields'
import { mixedProjectsOf, projectListOf, useProjects, type ProjectList, type ProjectPlacement, type WorkspaceLayout } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { SearchField } from '../SearchField'
import { Select } from '../primitives'
import { targetDisplayName } from '../targetName'
import { Badge, Checkbox, EmptyState, ErrorNote, IconButton, Modal, Spinner } from '../ui'
import { ProjectBatchFooter, useProjectBatch, type ProjectBatch } from './projectBatch'

const DRAG_TYPE = 'application/x-qingcode-manage-project'
const ALL_HOSTS = 'all'
type Drop = { id: string; placement: ProjectPlacement }

function filterProjects(projects: Project[], keyword: string): Project[] {
  if (!keyword) return projects
  return projects.filter(({ name, path }) => name.toLowerCase().includes(keyword) || path.toLowerCase().includes(keyword))
}

/**
 * 项目管理：集中处理侧栏里分散的项目操作，「批量管理」可多选后隐藏、恢复显示或删除。
 * 删除与隐藏写入 projects.json（手机端经网关同样不显示隐藏项目）；排序是本机显示偏好。
 */
export function ProjectManagerDialog({ initialLayout, onClose }: { initialLayout: WorkspaceLayout; onClose: () => void }) {
  const targets = useTargets((s) => s.targets)
  const load = useProjects((s) => s.load)
  const [hostFilter, setHostFilter] = useState(ALL_HOSTS)
  const [layout, setLayout] = useState(initialLayout)
  const [query, setQuery] = useState('')
  const keyword = query.trim().toLowerCase()
  const searchInput = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const selectedTarget = targets.find((target) => `target:${target.id}` === hostFilter)
  const visibleTargets = selectedTarget ? [selectedTarget] : targets
  const [batching, setBatching] = useState(false)
  // 与下方列表的筛选和顺序一致，供全选和 Shift 连续勾选使用。
  const rows = useProjects(useShallow((s) => {
    const targetIds = visibleTargets.map(({ id }) => id)
    return filterProjects(layout === 'mixed'
      ? mixedProjectsOf(s, targetIds)
      : targetIds.flatMap((id) => projectListOf(s, id).projects), keyword)
  }))
  const projectBatch = useProjectBatch(rows)
  const batch = batching ? projectBatch : undefined
  const scrollToTop = () => {
    if (listRef.current) listRef.current.scrollTop = 0
  }

  // 侧栏未展开的目标可能还没加载项目，打开对话框时补齐。
  useEffect(() => {
    const { byTarget } = useProjects.getState()
    for (const target of targets) if (!byTarget[target.id]) void load(target.id)
  }, [targets, load])

  return (
    <Modal
      title={t('项目管理')}
      description={t('隐藏状态会同步到手机端。删除会移除项目及其信任，保留磁盘文件。')}
      onClose={batch?.busy ? undefined : onClose}
      width="max-w-xl"
      footer={batch && <ProjectBatchFooter batch={batch} />}
      bodyClassName="flex flex-col overflow-hidden p-0"
    >
      {targets.length === 0 ? <EmptyState>{t('暂无项目。')}</EmptyState> : (
        <>
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-qn-border px-5 pb-3 pt-1">
            <Segmented<WorkspaceLayout>
              value={layout}
              options={[
                { value: 'grouped', label: t('按主机分组') },
                { value: 'mixed', label: t('按项目显示') },
              ]}
              onChange={(next) => {
                setLayout(next)
                scrollToTop()
              }}
            />
            <Select
              aria-label={t('按主机筛选项目')}
              className="w-60 min-w-0 max-w-full py-1.5"
              value={selectedTarget ? hostFilter : ALL_HOSTS}
              onValueChange={(value) => {
                setHostFilter(value)
                scrollToTop()
              }}
              options={[
                { value: ALL_HOSTS, label: t('全部主机') },
                ...targets.map((target) => ({ value: `target:${target.id}`, label: <ProjectHostLabel target={target} /> })),
              ]}
            />
            <SearchField
              boxed
              ref={searchInput}
              className="w-full"
              label={t('搜索项目名称或路径')}
              placeholder={t('搜索项目名称或路径')}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                scrollToTop()
              }}
              onClear={query ? () => {
                setQuery('')
                scrollToTop()
                searchInput.current?.focus()
              } : undefined}
            />
            <div className="flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <p className="text-ui-xs text-qn-muted">
                {batch ? t('勾选项目，按住 Shift 点击可连续勾选') : t('拖动排序，或聚焦拖柄后按 Alt+↑/↓')}
              </p>
              <button
                type="button"
                className="qn-button-subtle inline-flex min-h-7 shrink-0 items-center gap-1.5 px-2.5 py-1 text-ui-xs disabled:opacity-55"
                disabled={batch?.busy}
                onClick={() => {
                  projectBatch.reset()
                  setBatching(!batching)
                }}
              >
                <ListChecks size={13} className="shrink-0 text-qn-muted" aria-hidden />
                {batch ? t('退出批量管理') : t('批量管理')}
              </button>
            </div>
          </div>
          <div ref={listRef} className="qn-scroll min-h-0 flex-1 space-y-4 overflow-y-auto px-5 pb-4 pt-3">
            {layout === 'grouped'
              ? <GroupedProjects targets={visibleTargets} keyword={keyword} batch={batch} />
              : <MixedProjects key={selectedTarget ? hostFilter : ALL_HOSTS} targets={visibleTargets} targetId={selectedTarget?.id} keyword={keyword} batch={batch} />}
          </div>
        </>
      )}
    </Modal>
  )
}

function ProjectHostLabel({ target }: { target: Target }) {
  const name = targetDisplayName(target)
  const host = target.kind !== 'local' && target.host !== name ? target.host : undefined
  return (
    <span className="block min-w-0 leading-tight">
      <span className="block truncate">{name}</span>
      {host && (
        <>
          {' '}
          <span className="mt-0.5 block wrap-anywhere font-mono text-ui-xs whitespace-normal text-qn-muted">{host}</span>
        </>
      )}
    </span>
  )
}

function GroupedProjects({ targets, keyword, batch }: {
  targets: readonly Target[]
  keyword: string
  batch: ProjectBatch | undefined
}) {
  const lists = useProjects(useShallow((s) => targets.map((target) => projectListOf(s, target.id))))
  const sections = targets.flatMap((target, index) => {
    const list = lists[index]!
    const projects = filterProjects(list.projects, keyword)
    return !keyword || projects.length || list.loading || list.error ? [{ target, list: { ...list, projects } }] : []
  })
  if (!sections.length) return <EmptyState>{t('没有匹配结果')}</EmptyState>
  return sections.map(({ target, list }) => <TargetProjects key={target.id} target={target} list={list} batch={batch} />)
}

function TargetProjects({ target, list: { projects, loading, error }, batch }: {
  target: Target
  list: ProjectList
  batch: ProjectBatch | undefined
}) {
  const load = useProjects((s) => s.load)
  const move = useProjects((s) => s.move)
  const sortByRecent = useProjects((s) => s.sortByRecent)
  const name = targetDisplayName(target)
  const HostIcon = target.kind === 'local' ? Monitor : target.kind === 'ssh' ? Server : Zap

  return (
    <section aria-label={name}>
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <h3 className="flex min-w-0 items-center gap-2 text-ui font-semibold text-qn-text" data-qn-tip={name}>
          <HostIcon size={15} className="shrink-0 text-qn-muted" aria-hidden />
          <span className="truncate">{name}</span>
        </h3>
        {projects.length > 1 && <RecentSortButton onClick={() => sortByRecent(target.id)} />}
      </div>
      <ErrorNote message={error} onRetry={() => void load(target.id)} />
      {loading && projects.length === 0 ? <div className="py-2"><Spinner label={t('加载中…')} /></div> : (
        projects.length === 0 && !error ? <p className="py-1 text-ui text-qn-muted">{t('暂无项目。')}</p> : (
          <ManagedProjectList projects={projects} move={move} batch={batch} />
        )
      )}
    </section>
  )
}

function MixedProjects({ targets, targetId, keyword, batch }: {
  targets: readonly Target[]
  targetId?: string
  keyword: string
  batch: ProjectBatch | undefined
}) {
  const targetNames = new Map(targets.map((target) => [target.id, targetDisplayName(target)]))
  const targetIds = [...targetNames.keys()]
  const projects = useProjects(useShallow((s) => filterProjects(mixedProjectsOf(s, targetIds), keyword)))
  const lists = useProjects(useShallow((s) => targetIds.map((id) => projectListOf(s, id))))
  const pinned = useProjects((s) => s.pinned)
  const load = useProjects((s) => s.load)
  const move = useProjects((s) => s.moveMixed)
  const sortByRecent = useProjects((s) => s.sortMixedByRecent)
  const loading = lists.some((list) => list.loading)
  const hasErrors = lists.some((list) => list.error)

  return (
    <>
      {lists.map(({ error }, index) => {
        const id = targetIds[index]!
        return error && <ErrorNote key={id} message={`${targetNames.get(id)} · ${error}`} onRetry={() => void load(id)} />
      })}
      {projects.filter(({ id }) => !pinned.includes(id)).length > 1 && (
        <div className="mb-1.5 flex justify-end"><RecentSortButton onClick={() => sortByRecent(targetId)} /></div>
      )}
      {projects.length > 0 ? <ManagedProjectList projects={projects} move={move} targetNames={targetNames} batch={batch} /> : (
        loading ? <div className="py-2"><Spinner label={t('加载中…')} /></div> : !hasErrors && (
          <EmptyState>{keyword ? t('没有匹配结果') : t('暂无项目。')}</EmptyState>
        )
      )}
    </>
  )
}

function RecentSortButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="qn-button-subtle inline-flex min-h-7 shrink-0 items-center gap-1.5 px-2.5 py-1 text-ui-xs" onClick={onClick}>
      <Clock size={13} className="shrink-0 text-qn-muted" aria-hidden />
      {t('按最近打开排序')}
    </button>
  )
}

function ManagedProjectList({ projects, move, targetNames, batch }: {
  projects: readonly Project[]
  move: (id: string, anchorId: string, placement: ProjectPlacement) => void
  targetNames?: ReadonlyMap<string, string>
  batch: ProjectBatch | undefined
}) {
  const pinned = useProjects((s) => s.pinned)
  const [draggedId, setDraggedId] = useState<string | null>(null)
  const [drop, setDrop] = useState<Drop | null>(null)

  const clearDrag = () => {
    setDraggedId(null)
    setDrop(null)
  }

  // 置顶组与普通组各自排序，不能跨组拖放（与侧栏规则一致）。
  const locateDrop = (event: DragEvent<HTMLLIElement>, id: string): Drop | null => {
    if (!draggedId || draggedId === id || !event.dataTransfer.types.includes(DRAG_TYPE)
      || pinned.includes(draggedId) !== pinned.includes(id)) return null
    const rect = event.currentTarget.getBoundingClientRect()
    return { id, placement: event.clientY < rect.top + rect.height / 2 ? 'before' : 'after' }
  }

  return (
    <ul className="divide-y divide-qn-border rounded-lg bg-qn-inset">
      {projects.map((project, index) => {
        const isPinned = pinned.includes(project.id)
        const previous = projects[index - 1]
        const next = projects[index + 1]
        const indicator = drop?.id === project.id ? drop.placement : null
        return (
          <li
            key={project.id}
            className={`relative first:rounded-t-lg last:rounded-b-lg hover:bg-qn-hover focus-within:bg-qn-hover${draggedId === project.id ? ' opacity-50' : ''}`}
            draggable={!batch}
            onClickCapture={batch && ((event) => batch.selectRange(event, project.id))}
            onDragStart={(event) => {
              event.dataTransfer.effectAllowed = 'move'
              event.dataTransfer.setData(DRAG_TYPE, project.id)
              setDraggedId(project.id)
            }}
            onDragEnd={clearDrag}
            onDragOver={(event) => {
              const target = locateDrop(event, project.id)
              if (target) {
                event.preventDefault()
                event.dataTransfer.dropEffect = 'move'
              }
              setDrop((current) => current?.id === target?.id && current?.placement === target?.placement ? current : target)
            }}
            onDragLeave={(event) => {
              if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
              setDrop((current) => current?.id === project.id ? null : current)
            }}
            onDrop={(event) => {
              const target = locateDrop(event, project.id)
              if (target && draggedId && event.dataTransfer.getData(DRAG_TYPE) === draggedId) {
                event.preventDefault()
                move(draggedId, target.id, target.placement)
              }
              clearDrag()
            }}
          >
            {indicator && (
              <div aria-hidden className={`pointer-events-none absolute inset-x-0 z-10 h-0.5 rounded-full bg-qn-accent ${indicator === 'before' ? 'top-0' : 'bottom-0'}`} />
            )}
            {batch ? (
              <ProjectBatchRow project={project} pinned={isPinned} hostName={targetNames?.get(project.targetId)} batch={batch} />
            ) : (
              <ProjectManageRow
                project={project}
                pinned={isPinned}
                hostName={targetNames?.get(project.targetId)}
                // 拖放之外保留 Alt+↑/↓ 键盘排序，不额外占用按钮。
                onMoveUp={previous && pinned.includes(previous.id) === isPinned ? () => move(project.id, previous.id, 'before') : undefined}
                onMoveDown={next && pinned.includes(next.id) === isPinned ? () => move(project.id, next.id, 'after') : undefined}
              />
            )}
          </li>
        )
      })}
    </ul>
  )
}

function ProjectSummary({ project, pinned }: { project: Project; pinned: boolean }) {
  return (
    <>
      <span className="flex items-center gap-1.5">
        {pinned && <Pin size={12} className="shrink-0 text-qn-muted" aria-label={t('已置顶')} />}
        <span className={`truncate text-ui font-medium leading-tight ${project.hidden ? 'text-qn-muted' : 'text-qn-text'}`} data-qn-tip={project.name}>
          {project.name}
        </span>
        {project.hidden && <Badge>{t('已隐藏')}</Badge>}
      </span>
      <span className="mt-0.5 block truncate font-mono text-ui-xs leading-tight text-qn-muted" data-qn-tip={project.path}>
        {project.path}
      </span>
    </>
  )
}

function ProjectHostBadge({ name }: { name: string }) {
  return (
    <span className="max-w-1/4 shrink-0 truncate rounded-md bg-qn-active px-2 text-ui-xs leading-5 text-qn-muted" data-qn-tip={name}>
      {name}
    </span>
  )
}

function ProjectBatchRow({ project, pinned, hostName, batch }: {
  project: Project
  pinned: boolean
  hostName: string | undefined
  batch: ProjectBatch
}) {
  const message = batch.failures.get(project.id)
  return (
    <div className="px-3 py-1.5">
      <div className="flex items-center gap-2">
        <Checkbox
          checked={batch.isSelected(project.id)}
          disabled={batch.busy}
          onChange={(checked) => batch.toggle(project.id, checked)}
          className="min-w-0 flex-1 select-none [&>span]:min-w-0 [&>span]:flex-1"
        >
          <ProjectSummary project={project} pinned={pinned} />
        </Checkbox>
        {hostName && <ProjectHostBadge name={hostName} />}
      </div>
      {message && <p className="wrap-anywhere mt-1 pl-6 text-ui-sm text-qn-text">{message}</p>}
    </div>
  )
}

function ProjectManageRow({ project, pinned, hostName, onMoveUp, onMoveDown }: {
  project: Project
  pinned: boolean
  hostName?: string
  onMoveUp?: (() => void) | undefined
  onMoveDown?: (() => void) | undefined
}) {
  const hidden = project.hidden === true
  const setHidden = useProjects((s) => s.setHidden)
  const remove = useProjects((s) => s.remove)
  const [confirming, setConfirming] = useState(false)
  const [removing, setRemoving] = useState(false)

  const confirmRemove = async () => {
    setRemoving(true)
    try {
      await remove(project.id)
    } finally {
      setRemoving(false)
      setConfirming(false)
    }
  }

  return (
    <div className="flex items-center gap-2 px-3 py-1.5">
      <span
        tabIndex={0}
        role="button"
        aria-label={t('拖动排序 {name}', { name: project.name })}
        aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-qn-muted outline-none hover:text-qn-text focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
        onKeyDown={(event) => {
          if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
          if (event.key === 'ArrowUp' && onMoveUp) {
            event.preventDefault()
            onMoveUp()
          } else if (event.key === 'ArrowDown' && onMoveDown) {
            event.preventDefault()
            onMoveDown()
          }
        }}
      >
        <GripVertical size={14} aria-hidden />
      </span>
      <div className="min-w-0 flex-1"><ProjectSummary project={project} pinned={pinned} /></div>
      {hostName && <ProjectHostBadge name={hostName} />}
      {confirming ? (
        <div className="flex shrink-0 items-center gap-1">
          <button type="button" className="qn-button-subtle px-2 py-1 text-ui-xs text-qn-danger" disabled={removing} onClick={() => void confirmRemove()}>
            {removing ? t('删除中…') : t('确认删除')}
          </button>
          <button type="button" className="qn-button-subtle px-2 py-1 text-ui-xs" disabled={removing} onClick={() => setConfirming(false)}>
            {t('取消')}
          </button>
        </div>
      ) : (
        <div className="flex shrink-0 items-center gap-1">
          <IconButton label={hidden ? t('取消隐藏') : t('隐藏项目')} size="sm" className="hover:bg-qn-active" onClick={() => void setHidden(project, !hidden)}>
            {hidden ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
          </IconButton>
          <IconButton label={t('删除项目')} size="sm" className="hover:bg-qn-active" danger onClick={() => setConfirming(true)}>
            <Trash2 size={14} aria-hidden />
          </IconButton>
        </div>
      )}
    </div>
  )
}
