import { t } from '@qn/codex-client'
import { Check, FileText, Globe, PanelRightOpen } from 'lucide-react'
import type { ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useFiles } from '../../features/files'
import { collapseTerminal, useTerminalDockExpanded } from '../../features/terminal/dockState'
import { transitionLayout } from '../../lib/viewTransition'
import { closeBrowserPreview, useBrowserPreview } from '../../store/browserPreview'
import { currentChatKey, currentSideChat, useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { MenuItem } from '../primitives'
import { DOCK_TOOLS } from './dockTools'
import { showBrowser, showChat, showWorkspaceDock } from './rightPanelActions'
import type { RightPanel } from './rightPanelLayout'

export type RightPanelItem = {
  id: RightPanel
  label: string
  hint?: string
  icon: ReactNode
  checked: boolean
  /** 会话相关的面板（文件、侧聊）在菜单里与工具分组显示。 */
  group: 'tool' | 'chat'
}

/** 全部面板的名称与图标，按标题栏和菜单的显示顺序排列；没有浏览器能力时不含浏览器。 */
export function rightPanelMeta(): Array<Omit<RightPanelItem, 'checked'>> {
  return [
    ...(window.qn?.browserPreview ? [{ id: 'preview' as const, label: t('浏览器'), icon: <Globe size={15} aria-hidden />, group: 'tool' as const }] : []),
    ...DOCK_TOOLS.map(({ id, label, icon, hint }) => ({ id, label, icon, hint, group: 'tool' as const })),
    { id: 'files', label: t('已打开的文件'), icon: <FileText size={15} aria-hidden />, group: 'chat' },
    { id: 'sideChat', label: t('侧边对话'), icon: <PanelRightOpen size={15} aria-hidden />, group: 'chat' },
  ]
}

// 多处入口共用一个计数，后发起的切换让先前排队的过渡作废。
let layoutRequest = 0

/** 标题栏菜单、右侧标签条共用的面板状态与切换逻辑。 */
export function useRightPanels() {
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
  const picker = useDock((s) => s.picker)
  const filesOpen = useFiles((s) => s.open)
  const hasFiles = useFiles((s) => s.tabs.length > 0)
  const terminalExpanded = useTerminalDockExpanded()
  const previewRequest = useBrowserPreview((s) => s.request)
  const preview = view === 'preview' ? previewRequest : null

  const previewVisible = view === 'preview' && !terminalExpanded && !!preview
  const toolVisible = view === 'chat' ? tool : null
  const pickerVisible = view === 'chat' && picker
  const filesVisible = view === 'chat' && filesOpen && hasFiles
  const sideVisible = view === 'chat' && !terminalExpanded && sideOpen
  const expanded = !!(previewVisible || toolVisible || pickerVisible || filesVisible || sideVisible)

  function updateLayout(update: () => void) {
    const request = ++layoutRequest
    transitionLayout('view', () => {
      if (request !== layoutRequest || chatKey !== currentChatKey(useCodex.getState()) || view !== useDock.getState().view) return
      if (preview && preview.id !== useBrowserPreview.getState().request?.id) return
      update()
    })
  }

  function select(panel: RightPanel, checked: boolean) {
    updateLayout(() => {
      if (panel === 'preview') {
        if (checked) closeBrowserPreview()
        else if (preview) collapseTerminal()
        else showBrowser(targetId, cwd)
        return
      }
      // 侧聊挂在主聊区里，必须还原终端；工具与文件在终端旁，保持终端最大化。
      if (panel === 'sideChat' && (view !== 'chat' || terminalExpanded)) showChat()
      else if (view !== 'chat') showWorkspaceDock()
      // 选择页与工具同宽，选工具时由 showTool 原位替换；其他面板先关掉选择页。
      if (panel === 'files' || panel === 'sideChat') useDock.getState().hidePicker()
      if (panel === 'sideChat') {
        const state = useCodex.getState()
        if (checked || !currentSideChat(state)?.open) state.toggleSideChat()
      } else if (panel === 'files') useFiles.getState().setOpen(!checked)
      else if (checked) useDock.getState().hideTool()
      else useDock.getState().showTool(panel)
    })
  }

  const available = (id: RightPanel) => id === 'preview' ? !!window.qn?.browserPreview && (!!preview || !!(targetId && cwd))
    : id === 'files' ? hasFiles
    : id === 'sideChat' ? !!threadId
    : true
  const checked = (id: RightPanel) => id === 'preview' ? previewVisible
    : id === 'files' ? filesVisible
    : id === 'sideChat' ? sideVisible
    : toolVisible === id
  const items: RightPanelItem[] = rightPanelMeta().filter(({ id }) => available(id)).map((meta) => ({ ...meta, checked: checked(meta.id) }))

  return {
    targetId, cwd, chatKey, view, tool, filesOpen, hasFiles, sideOpen, sideEnding, sideDraftId, terminalExpanded, preview,
    previewVisible, toolVisible, pickerVisible, filesVisible, sideVisible, expanded, items, select, updateLayout,
  }
}

export function RightPanelMenuItem({ item, onSelect }: { item: RightPanelItem; onSelect: () => void }) {
  return <MenuItem role="menuitemcheckbox" aria-checked={item.checked} icon={item.icon}
    hint={<span className="flex items-center gap-2">{item.hint}<span className="w-4">{item.checked && <Check size={14} aria-hidden />}</span></span>}
    onSelect={onSelect}>{item.label}</MenuItem>
}
