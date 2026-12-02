import { t } from '@qn/codex-client'
import { Check, ChevronDown, FileText, Globe, PanelRightClose, PanelRightOpen } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useFiles } from '../../features/files'
import { terminalScope, useTerminalDock } from '../../features/terminal/dockState'
import { transitionLayout } from '../../lib/viewTransition'
import { browserPreviewScope, closeBrowserPreview, openBrowserPreview, restoreBrowserPreview, useBrowserPreview, type BrowserPreviewRequest } from '../../store/browserPreview'
import { currentChatKey, currentSideChat, useCodex } from '../../store/codex'
import { useDock, type DockTool } from '../../store/dock'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, Tip } from '../primitives'
import { IconButton } from '../ui'
import { DOCK_TOOLS } from './WorkspaceDock'

type Panel = DockTool | 'preview' | 'files' | 'sideChat'
type PanelLayout = {
  tool: DockTool | null
  files: boolean
  sideDraftId?: symbol
  preview?: BrowserPreviewRequest
}

function collapseTerminal() {
  const { currentTargetId, currentCwd } = useCodex.getState()
  const terminal = useTerminalDock.getState()
  const scope = terminalScope(currentTargetId, currentCwd)
  if (terminal.open && terminal.preferences[scope]?.expanded) terminal.remember(scope, { expanded: false })
}

function showChat() {
  collapseTerminal()
  closeBrowserPreview()
  useDock.getState().setView('chat')
}

export function RightPanelControls({ showWorkspace, terminalExpanded, preview }: {
  showWorkspace: boolean
  terminalExpanded: boolean
  preview?: BrowserPreviewRequest | null
}) {
  const targetId = useCodex((s) => s.currentTargetId)
  const cwd = useCodex((s) => s.currentCwd)
  const threadId = useCodex((s) => s.currentThreadId)
  const chatKey = useCodex(currentChatKey)
  const { sideOpen, sideEnding, sideDraftId } = useCodex(useShallow((s) => {
    const side = currentSideChat(s)
    return { sideOpen: !!side?.open, sideEnding: !!side?.ending, sideDraftId: side?.draftId }
  }))
  const view = useDock((s) => s.view)
  const tool = useDock((s) => s.tool)
  const filesOpen = useFiles((s) => s.open)
  const hasFiles = useFiles((s) => s.tabs.length > 0)
  const scope = browserPreviewScope(targetId, cwd)
  const layouts = useRef(new Map<string, PanelLayout>())
  const requestId = useRef(0)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const openedFromToggle = useRef(false)
  const [menuOpen, setMenuOpen] = useState(false)

  const previewVisible = view === 'preview' && !terminalExpanded && !!preview
  const toolVisible = view === 'chat' ? tool : null
  const filesVisible = view === 'chat' && filesOpen && hasFiles
  const sideVisible = view === 'chat' && !terminalExpanded && sideOpen
  const expanded = !!(previewVisible || toolVisible || filesVisible || sideVisible)

  useLayoutEffect(() => {
    if (!showWorkspace || !expanded) return
    // 预览独占右侧。收起整组时也记录它背后的面板，恢复后仍可从预览切回。
    layouts.current.set(scope, {
      tool: previewVisible ? tool : toolVisible,
      files: previewVisible ? filesOpen : filesVisible,
      sideDraftId: (previewVisible || sideVisible) && sideOpen ? sideDraftId : undefined,
      preview: previewVisible ? preview ?? undefined : undefined,
    })
  }, [showWorkspace, expanded, scope, previewVisible, preview, tool, toolVisible, filesOpen, filesVisible, sideVisible, sideDraftId, sideOpen])

  if (!showWorkspace) return null

  const recent = layouts.current.get(scope)
  const canPreview = !!window.qn?.browserPreview
  const recentPreview = canPreview ? recent?.preview : undefined
  const recentSideChat = !!sideDraftId && !sideEnding && sideDraftId === recent?.sideDraftId
  const recentFiles = hasFiles && !!recent?.files
  const recentTool = recent?.tool ?? null
  const canRestore = !!(preview || recentPreview || recentSideChat || recentFiles || recentTool)

  function updateLayout(update: () => void) {
    const request = ++requestId.current
    transitionLayout('view', () => {
      if (request !== requestId.current || chatKey !== currentChatKey(useCodex.getState()) || view !== useDock.getState().view) return
      if (preview && preview.id !== useBrowserPreview.getState().request?.id) return
      update()
    })
  }

  function togglePanels() {
    if (expanded) {
      updateLayout(() => {
        if (previewVisible || toolVisible) useDock.getState().hideTool()
        if (previewVisible || filesVisible) useFiles.getState().setOpen(false)
        if (previewVisible || sideVisible) useCodex.getState().closeSideChat()
        if (previewVisible) closeBrowserPreview()
      })
    } else if (preview && terminalExpanded) {
      updateLayout(collapseTerminal)
    } else if (canRestore) {
      updateLayout(() => {
        showChat()
        if (recentTool) useDock.getState().showTool(recentTool)
        if (recentFiles) useFiles.getState().setOpen(true)
        if (recentSideChat && currentSideChat(useCodex.getState())?.draftId === recent?.sideDraftId) useCodex.getState().openSideChat()
        if (recentPreview) restoreBrowserPreview(recentPreview)
      })
    } else {
      openedFromToggle.current = true
      setMenuOpen(true)
    }
  }

  function selectPanel(panel: Panel, checked: boolean) {
    updateLayout(() => {
      if (panel === 'preview') {
        if (checked) closeBrowserPreview()
        else if (preview) collapseTerminal()
        else {
          showChat()
          openBrowserPreview(targetId, cwd)
        }
        return
      }
      if (view !== 'chat' || terminalExpanded) showChat()
      if (panel === 'sideChat') {
        const state = useCodex.getState()
        if (checked || !currentSideChat(state)?.open) state.toggleSideChat()
      } else if (panel === 'files') useFiles.getState().setOpen(!checked)
      else if (checked) useDock.getState().hideTool()
      else useDock.getState().showTool(panel)
    })
  }

  function menuItem(panel: Panel, label: string, icon: ReactNode, checked: boolean, shortcut?: string) {
    return <MenuItem key={panel} role="menuitemcheckbox" aria-checked={checked} icon={icon}
      hint={<span className="flex items-center gap-2">{shortcut}<span className="w-4">{checked && <Check size={14} aria-hidden />}</span></span>}
      onSelect={() => selectPanel(panel, checked)}>{label}</MenuItem>
  }

  const showPreviewItem = canPreview && (!!preview || !!(targetId && cwd))
  const label = expanded ? t('收起右侧面板') : canRestore ? t('展开右侧面板') : t('选择右侧面板')
  return (
    <div className="qn-toolbar mr-2 flex shrink-0 items-center rounded-md bg-qn-chrome" data-no-drag>
      <Menu open={menuOpen} onOpenChange={setMenuOpen}>
        <IconButton id="qn-right-panel-toggle" ref={toggleRef} label={label} tooltipSide="bottom"
          aria-expanded={expanded || (openedFromToggle.current && menuOpen)} aria-haspopup={!expanded && !canRestore ? 'menu' : undefined}
          data-qn-disclosure className="h-7 w-7 rounded-md" onClick={togglePanels}>
          {expanded ? <PanelRightClose size={16} aria-hidden /> : <PanelRightOpen size={16} aria-hidden />}
        </IconButton>
        <Tip label={t('右侧面板菜单')} side="bottom">
          <MenuTrigger asChild>
            <IconButton label={t('右侧面板菜单')} tooltip={false} className="h-7 w-5 rounded-md">
              <ChevronDown size={13} aria-hidden />
            </IconButton>
          </MenuTrigger>
        </Tip>
        <MenuContent align="end" onCloseAutoFocus={(event) => {
          if (!openedFromToggle.current) return
          openedFromToggle.current = false
          event.preventDefault()
          toggleRef.current?.focus()
        }}>
          {showPreviewItem && menuItem('preview', t('网页预览'), <Globe size={15} aria-hidden />, previewVisible)}
          {DOCK_TOOLS.map(({ id, label, icon, hint }) => menuItem(id, label, icon, toolVisible === id, hint))}
          {(hasFiles || threadId) && <MenuSeparator />}
          {hasFiles && menuItem('files', t('已打开的文件'), <FileText size={15} aria-hidden />, filesVisible)}
          {threadId && menuItem('sideChat', t('侧边对话'), <PanelRightOpen size={15} aria-hidden />, sideVisible)}
        </MenuContent>
      </Menu>
    </div>
  )
}
