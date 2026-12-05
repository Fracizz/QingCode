import { CalendarClock, FileText, FolderTree, GitBranch, Globe, PanelRightOpen, Play, Search, X } from 'lucide-react'
import { lazy, Suspense, useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { t } from '@qn/codex-client'
import { FileExplorer, SearchPanel, toWorkspaceRoot } from '../../features/explorer'
import { isWithinPath } from '../../features/explorer/treeModel'
import { useFiles } from '../../features/files'
import { useWorkspaceWidth } from '../../hooks/useWorkspaceWidth'
import { panelWidthLayout, sidePanelMaxWidth } from '../../lib/layout'
import { transitionLayout } from '../../lib/viewTransition'
import { currentSideChat, useCodex } from '../../store/codex'
import { FILES_MIN, TOOL_MIN, toolPanelLayout, useDock, type DockTool } from '../../store/dock'
import { useTargets } from '../../store/targets'
import { MenuItemContent, Tip } from '../primitives'
import { ResizeHandle } from '../ResizeHandle'
import { IconButton, Spinner } from '../ui'
import { showBrowser } from './rightPanelActions'

const FilePane = lazy(() => import('../../features/files/FilePane').then(({ FilePane }) => ({ default: FilePane })))
const GitPanel = lazy(() => import('../../features/git/GitPanel').then(({ GitPanel }) => ({ default: GitPanel })))
const RunPanel = lazy(() => import('../../features/run/RunPanel').then(({ RunPanel }) => ({ default: RunPanel })))
const SchedulePanel = lazy(() => import('../../features/schedule/SchedulePanel').then(({ SchedulePanel }) => ({ default: SchedulePanel })))

function PaneLoading() {
  return <div className="m-auto"><Spinner label={t('正在加载…')} /></div>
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

const pickerItemClass = 'flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2.5 py-1 text-left text-qn-text outline-none hover:bg-qn-hover focus-visible:bg-qn-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-qn-outline-hover disabled:opacity-40 disabled:hover:bg-transparent'
const toolButtonClass = '@max-[19rem]:size-6'

function openWorkspaceBrowser() {
  transitionLayout('view', () => {
    const { currentTargetId, currentCwd } = useCodex.getState()
    if (currentTargetId && currentCwd) showBrowser(currentTargetId, currentCwd)
  })
}

/** 收起选择页后把焦点还给标题栏的右侧面板按钮，键盘用户不会落到页面开头。 */
function focusPanelToggle() {
  document.getElementById('qn-right-panel-toggle')?.focus()
}

/**
 * 工具列的「选择面板」页：标题栏右侧面板按钮在没有可恢复布局时打开它。
 * 条目与标题栏箭头菜单一致；工具在原位替换，浏览器面板与侧边对话按各自宽度展开。
 */
function PanelPicker() {
  const scope = useWorkspaceScope()
  const targetId = useCodex((s) => s.currentTargetId)
  const cwd = useCodex((s) => s.currentCwd)
  const threadId = useCodex((s) => s.currentThreadId)
  const hasFiles = useFiles((s) => s.tabs.length > 0)
  const listRef = useRef<HTMLDivElement>(null)
  const canPreview = !!window.qn?.browserPreview
  const projectReason = 'reason' in scope ? scope.reason : null

  useEffect(() => {
    // 打开即把焦点放到第一个可用条目，键盘可直接上下选择。
    listRef.current?.querySelector<HTMLButtonElement>('button:enabled')?.focus()
  }, [])

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault()
      useDock.getState().hideTool()
      focusPanelToggle()
      return
    }
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (!step) return
    const buttons = [...(listRef.current?.querySelectorAll<HTMLButtonElement>('button:enabled') ?? [])]
    if (!buttons.length) return
    event.preventDefault()
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
    buttons[(index + step + buttons.length) % buttons.length]?.focus()
  }

  const openFiles = () => transitionLayout('dock', () => {
    useDock.getState().hidePicker()
    useFiles.getState().setOpen(true)
  })
  const openSideChat = () => transitionLayout('view', () => {
    useDock.getState().hidePicker()
    const state = useCodex.getState()
    if (!currentSideChat(state)?.open) state.toggleSideChat()
  })

  const item = (key: string, label: string, icon: ReactNode, onClick: () => void, options: { hint?: string; disabled?: boolean } = {}) => (
    <button key={key} type="button" className={pickerItemClass} disabled={options.disabled} onClick={onClick}>
      <MenuItemContent icon={icon} hint={options.hint}>{label}</MenuItemContent>
    </button>
  )

  return (
    <div ref={listRef} role="group" aria-label={t('选择面板')} className="qn-scroll flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto p-1.5 text-ui"
      onKeyDown={onKeyDown}>
      {projectReason && <p className="px-2.5 pb-1 pt-0.5 text-ui-sm text-qn-muted">{projectReason}</p>}
      {canPreview && item('preview', t('浏览器'), <Globe size={15} aria-hidden />, openWorkspaceBrowser, { disabled: !targetId || !cwd })}
      {DOCK_TOOLS.map(({ id, label, icon, hint }) => item(id, label, icon, () => useDock.getState().showTool(id),
        { hint, disabled: id !== 'schedule' && !!projectReason }))}
      {(hasFiles || threadId) && <div className="mx-1 my-1 h-px shrink-0 bg-qn-border" />}
      {hasFiles && item('files', t('已打开的文件'), <FileText size={15} aria-hidden />, openFiles)}
      {threadId && item('sideChat', t('侧边对话'), <PanelRightOpen size={15} aria-hidden />, openSideChat)}
    </div>
  )
}

/** 右侧停靠栏的工具列与文件查看面板各自可拖动宽度。 */
export function WorkspaceDock() {
  const scope = useWorkspaceScope()
  const hasProject = useCodex((s) => !!(s.currentTargetId && s.currentCwd))
  const tool = useDock((s) => s.tool)
  const picker = useDock((s) => s.picker)
  const preferredFilesWidth = useDock((s) => s.filesWidth)
  const preferredToolWidth = useDock((s) => s.toolWidth)
  const filesOpen = useFiles((s) => s.open)
  const workspaceWidth = useWorkspaceWidth()
  if (!tool && !filesOpen && !picker) return null
  const meta = DOCK_TOOLS.find((item) => item.id === tool)
  const showPicker = picker && !meta
  const toolColumn = !!meta || showPicker
  // 文件查看与工具列并排时共用上限，给工具留出最小宽度。极窄时两边各保留空间。
  const dockMax = sidePanelMaxWidth(workspaceWidth)
  const toolReserve = toolColumn ? Math.min(TOOL_MIN, Math.floor(dockMax / 2)) : 0
  const files = panelWidthLayout(preferredFilesWidth, FILES_MIN, dockMax - toolReserve)
  const filesWidth = filesOpen ? files.width : 0
  const toolLayout = panelWidthLayout(preferredToolWidth, TOOL_MIN, dockMax - filesWidth)

  return (
    <div className="qn-vt-dock flex min-h-0 shrink-0 bg-qn-bg">
      {filesOpen && (
        <div className="qn-vt-dock-files relative flex min-h-0 min-w-0 shrink-0 flex-col border-l border-qn-border" style={{ width: filesWidth }}>
          {files.max > files.min && <ResizeHandle
            orientation="vertical"
            direction={-1}
            value={filesWidth}
            min={files.min}
            max={files.max}
            onChange={(width) => useDock.getState().setFilesWidth(width)}
            label={t('调整文件面板宽度')}
            className="absolute inset-y-0 -left-1 z-10"
          />}
          <Suspense fallback={<PaneLoading />}>
            <FilePane scope={'reason' in scope ? undefined : scope} className="min-h-0 flex-1" />
          </Suspense>
        </div>
      )}
      {toolColumn && (
        <div
          className="qn-vt-dock-tool @container relative flex min-h-0 min-w-0 shrink-0 flex-col border-l border-qn-border bg-qn-sidebar"
          style={{ width: toolLayout.width }}
        >
          {toolLayout.max > toolLayout.min && <ResizeHandle
            orientation="vertical"
            direction={-1}
            value={toolLayout.width}
            min={toolLayout.min}
            max={toolLayout.max}
            onChange={useDock.getState().setToolWidth}
            label={t('调整工具栏宽度')}
            className="absolute inset-y-0 -left-1 z-10"
          />}
          <div className="qn-toolbar flex h-9 shrink-0 items-center gap-1 border-b border-qn-border bg-qn-sidebar px-2 @max-[19rem]:gap-0.5 @max-[19rem]:px-1">
            {DOCK_TOOLS.map((item) => (
              <IconButton
                key={item.id}
                label={t('{label}（{hint}）', { label: item.label, hint: item.hint })}
                className={toolButtonClass}
                aria-pressed={!showPicker && item.id === tool}
                onClick={() => useDock.getState().toggleTool(item.id)}
              >
                {item.icon}
              </IconButton>
            ))}
            {window.qn?.browserPreview && (
              <IconButton label={t('浏览器')} className={toolButtonClass} disabled={!hasProject} onClick={openWorkspaceBrowser}>
                <Globe size={15} aria-hidden />
              </IconButton>
            )}
            <span className="ml-1 min-w-0 flex-1 truncate text-ui-sm text-qn-muted">{meta ? meta.label : t('选择面板')}</span>
            <IconButton label={t('收起')} className={toolButtonClass} onClick={() => useDock.getState().hideTool()}>
              <X size={14} />
            </IconButton>
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {meta ? (
              <Suspense fallback={<PaneLoading />}>
                <ToolBody tool={meta.id} />
              </Suspense>
            ) : <PanelPicker />}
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
