import { CalendarClock, FolderTree, GitBranch, Play, Search, X } from 'lucide-react'
import { lazy, Suspense, useSyncExternalStore, type ReactNode } from 'react'
import { t } from '@qn/codex-client'
import { FileExplorer, SearchPanel, toWorkspaceRoot } from '../../features/explorer'
import { isWithinPath } from '../../features/explorer/treeModel'
import { useFiles } from '../../features/files'
import { useCodex } from '../../store/codex'
import { FILES_MAX, FILES_MIN, TOOL_MIN, toolPanelLayout, useDock, type DockTool } from '../../store/dock'
import { useTargets } from '../../store/targets'
import { useUi } from '../../store/ui'
import { Tip } from '../primitives'
import { ResizeHandle } from '../ResizeHandle'
import { IconButton, Spinner } from '../ui'

const FilePane = lazy(() => import('../../features/files/FilePane').then(({ FilePane }) => ({ default: FilePane })))
const GitPanel = lazy(() => import('../../features/git/GitPanel').then(({ GitPanel }) => ({ default: GitPanel })))
const RunPanel = lazy(() => import('../../features/run/RunPanel').then(({ RunPanel }) => ({ default: RunPanel })))
const SchedulePanel = lazy(() => import('../../features/schedule/SchedulePanel').then(({ SchedulePanel }) => ({ default: SchedulePanel })))

function PaneLoading() {
  return <div className="m-auto"><Spinner label={t('正在加载…')} /></div>
}

function subscribeWindowResize(onResize: () => void) {
  window.addEventListener('resize', onResize)
  return () => window.removeEventListener('resize', onResize)
}

function useWorkspaceWidth() {
  const windowWidth = useSyncExternalStore(subscribeWindowResize, () => window.innerWidth)
  const sidebarWidth = useUi((s) => s.sidebarCollapsed ? 0 : s.sidebarWidth)
  return windowWidth - sidebarWidth
}

export const DOCK_TOOLS: Array<{ id: DockTool; label: string; hint: string; icon: ReactNode }> = [
  { id: 'explorer', label: t('资源管理器'), hint: 'Ctrl Shift E', icon: <FolderTree size={15} /> },
  { id: 'search', label: t('搜索'), hint: 'Ctrl Shift F', icon: <Search size={15} /> },
  { id: 'git', label: t('源代码管理'), hint: 'Ctrl Shift G', icon: <GitBranch size={15} /> },
  { id: 'run', label: t('运行'), hint: 'Ctrl Shift R', icon: <Play size={15} /> },
  { id: 'schedule', label: t('定时任务'), hint: 'Ctrl Shift Y', icon: <CalendarClock size={15} /> },
]

/** 文件/Git 功能作用于当前项目；未选项目或目标未连接时给出提示。 */
export function useWorkspaceScope(): { targetId: string; cwd: string } | { reason: string } {
  const targetId = useCodex((s) => s.currentTargetId)
  const cwd = useCodex((s) => s.currentCwd)
  const ready = useTargets((s) => (targetId ? s.states[targetId]?.state === 'ready' : false))
  if (!targetId || !cwd) return { reason: t('先在左侧选择一个项目') }
  if (!ready) return { reason: t('目标未连接') }
  return { targetId, cwd: toWorkspaceRoot(cwd) }
}

function ToolBody({ tool, primary = false }: { tool: DockTool; primary?: boolean }) {
  const scope = useWorkspaceScope()
  const activeFilePath = useFiles(({ tabs, activeId }) => {
    if (tool !== 'explorer' || 'reason' in scope) return undefined
    const inProject = (tab: (typeof tabs)[number]) => tab.targetId === scope.targetId && isWithinPath(toWorkspaceRoot(tab.path), scope.cwd)
    const visible = primary ? tabs.filter(inProject) : tabs
    const active = visible.find((tab) => tab.id === activeId) ?? visible[0]
    return active?.kind === 'file' && inProject(active) ? toWorkspaceRoot(active.path) : undefined
  })
  if (tool === 'schedule') return <SchedulePanel key={'reason' in scope ? 'schedule' : `${scope.targetId}:${scope.cwd}`}
    targetId={'reason' in scope ? undefined : scope.targetId} cwd={'reason' in scope ? undefined : scope.cwd} />
  if ('reason' in scope) {
    return <div className="px-4 py-6 text-center text-ui text-qn-dim">{scope.reason}</div>
  }
  // key 按项目区分，切换项目时重建内部状态。
  const key = `${scope.targetId}:${scope.cwd}`
  if (tool === 'explorer') return <FileExplorer key={key} targetId={scope.targetId} root={scope.cwd} activeFilePath={activeFilePath} className="min-h-0 flex-1" />
  if (tool === 'search') return <SearchPanel key={key} targetId={scope.targetId} root={scope.cwd} className="min-h-0 flex-1" />
  if (tool === 'run') return <RunPanel key={key} targetId={scope.targetId} cwd={scope.cwd} />
  return <GitPanel key={key} targetId={scope.targetId} cwd={scope.cwd} />
}

/** 右侧停靠栏的工具列与文件查看面板各自可拖动宽度。 */
export function WorkspaceDock() {
  const scope = useWorkspaceScope()
  const tool = useDock((s) => s.tool)
  const preferredFilesWidth = useDock((s) => s.filesWidth)
  const preferredToolWidth = useDock((s) => s.toolWidth)
  const filesOpen = useFiles((s) => s.open)
  const workspaceWidth = useWorkspaceWidth()
  if (!tool && !filesOpen) return null
  const meta = DOCK_TOOLS.find((item) => item.id === tool)
  // 文件面板与工具同时打开时，先给工具的最小宽度和余下的主区留出空间。
  const filesMax = tool ? Math.max(0, Math.min(FILES_MAX, workspaceWidth - Math.ceil(TOOL_MIN * 3 / 2))) : FILES_MAX
  const filesWidth = filesOpen ? Math.min(preferredFilesWidth, filesMax) : 0
  const toolLayout = toolPanelLayout(preferredToolWidth, workspaceWidth - filesWidth)

  return (
    <div className="qn-vt-dock flex min-h-0 shrink-0 bg-qn-bg">
      {filesOpen && (
        <div className="qn-vt-dock-files relative flex min-h-0 min-w-0 shrink-0 flex-col border-l border-qn-border" style={{ width: filesWidth }}>
          {filesMax > FILES_MIN && <ResizeHandle
            orientation="vertical"
            direction={-1}
            value={filesWidth}
            min={FILES_MIN}
            max={filesMax}
            onChange={(width) => useDock.getState().setFilesWidth(width)}
            label={t('调整文件面板宽度')}
            className="absolute inset-y-0 -left-1 z-10"
          />}
          <Suspense fallback={<PaneLoading />}>
            <FilePane scope={'reason' in scope ? undefined : scope} className="min-h-0 flex-1" />
          </Suspense>
        </div>
      )}
      {tool && meta && (
        <div
          className="qn-vt-dock-tool relative flex min-h-0 min-w-0 shrink-0 flex-col border-l border-qn-border bg-qn-sidebar"
          style={{ width: toolLayout.width }}
        >
          <ResizeHandle
            orientation="vertical"
            direction={-1}
            value={toolLayout.width}
            min={toolLayout.min}
            max={toolLayout.max}
            onChange={useDock.getState().setToolWidth}
            label={t('调整工具栏宽度')}
            className="absolute inset-y-0 -left-1 z-10"
          />
          <div className="qn-toolbar flex h-9 shrink-0 items-center gap-1 border-b border-qn-border bg-qn-sidebar px-2">
            {DOCK_TOOLS.map((item) => (
              <IconButton
                key={item.id}
                label={t('{label}（{hint}）', { label: item.label, hint: item.hint })}
                aria-pressed={item.id === tool}
                onClick={() => useDock.getState().toggleTool(item.id)}
              >
                {item.icon}
              </IconButton>
            ))}
            <span className="ml-1 min-w-0 flex-1 truncate text-ui-sm text-qn-muted">{meta.label}</span>
            <IconButton label={t('收起')} onClick={() => useDock.getState().hideTool()}>
              <X size={14} />
            </IconButton>
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <Suspense fallback={<PaneLoading />}>
              <ToolBody tool={tool} />
            </Suspense>
          </div>
        </div>
      )}
    </div>
  )
}

export function ProjectFilesView({ onQuickOpen }: { onQuickOpen: () => void }) {
  const scope = useWorkspaceScope()
  const tool = useDock((s) => s.fileTool)
  const preferredWidth = useDock((s) => s.toolWidth)
  const { width, min, max } = toolPanelLayout(preferredWidth, useWorkspaceWidth())
  if ('reason' in scope) return <div className="m-auto text-ui-md text-qn-muted">{scope.reason}</div>
  const actionClass = 'qn-press rounded-lg px-3 py-1.5 text-ui leading-5 text-qn-muted hover:text-qn-text'
  return (
    <main aria-label={t('项目文件')} className="flex min-h-0 min-w-0 flex-1">
      <aside className="relative flex min-h-0 min-w-0 shrink-0 flex-col border-r border-qn-border bg-qn-sidebar" style={{ width }}>
        <div className="qn-toolbar flex flex-wrap items-center gap-1 border-b border-qn-border bg-qn-sidebar p-1.5 text-ui-sm">
          <button type="button" className={actionClass} aria-pressed={tool === 'explorer'}
            onClick={() => useDock.getState().toggleTool('explorer')}>{t('目录')}</button>
          <Tip label="Ctrl+P">
            <button type="button" className={actionClass} onClick={onQuickOpen} aria-keyshortcuts="Control+p">{t('找文件')}</button>
          </Tip>
          <button type="button" className={actionClass} aria-pressed={tool === 'search'}
            onClick={() => useDock.getState().toggleTool('search')}>{t('搜内容')}</button>
        </div>
        <ToolBody tool={tool} primary />
        <ResizeHandle orientation="vertical" value={width} min={min} max={max}
          label={t('调整文件导航宽度')} className="absolute inset-y-0 -right-1" onChange={useDock.getState().setToolWidth} />
      </aside>
      <Suspense fallback={<PaneLoading />}>
        <FilePane primary scope={scope} className="min-w-0 flex-1" />
      </Suspense>
    </main>
  )
}
