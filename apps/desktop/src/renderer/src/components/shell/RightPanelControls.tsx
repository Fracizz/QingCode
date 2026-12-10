import { t } from '@qn/codex-client'
import { Check, ChevronDown, PanelRightClose, PanelRightOpen, Pin } from 'lucide-react'
import { useLayoutEffect, useRef } from 'react'
import { useFiles } from '../../features/files'
import { collapseTerminal } from '../../features/terminal/dockState'
import { browserPreviewScope, closeBrowserPreview, restoreBrowserPreview, type BrowserPreviewRequest } from '../../store/browserPreview'
import { currentSideChat, useCodex } from '../../store/codex'
import { useDock, type DockTool } from '../../store/dock'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuSub, MenuSubContent, MenuSubTrigger, MenuTrigger, Tip } from '../primitives'
import { IconButton } from '../ui'
import { showChat, showWorkspaceDock } from './rightPanelActions'
import { rightPanelMeta, RightPanelMenuItem, useRightPanels } from './useRightPanels'

type PanelLayout = {
  tool: DockTool | null
  files: boolean
  sideDraftId?: symbol
  preview?: BrowserPreviewRequest
}

export function RightPanelControls({ showWorkspace }: { showWorkspace: boolean }) {
  const {
    targetId, cwd, tool, filesOpen, hasFiles, sideOpen, sideEnding, sideDraftId, terminalExpanded, preview,
    previewVisible, toolVisible, pickerVisible, filesVisible, sideVisible, expanded, items, select, updateLayout,
  } = useRightPanels()
  const pinned = useDock((s) => s.pinned)
  const scope = browserPreviewScope(targetId, cwd)
  const layouts = useRef(new Map<string, PanelLayout>())
  const toggleRef = useRef<HTMLButtonElement>(null)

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

  function togglePanels() {
    if (expanded) {
      updateLayout(() => {
        if (previewVisible || toolVisible || pickerVisible) useDock.getState().hideTool()
        if (previewVisible || filesVisible) useFiles.getState().setOpen(false)
        if (previewVisible || sideVisible) useCodex.getState().closeSideChat()
        if (previewVisible) closeBrowserPreview()
      })
    } else if (preview && terminalExpanded) {
      updateLayout(collapseTerminal)
    } else if (canRestore) {
      updateLayout(() => {
        // 只有侧聊和预览需要主聊区；仅恢复工具或文件时保持终端最大化。
        if (recentSideChat || recentPreview) showChat()
        else showWorkspaceDock()
        if (recentTool) useDock.getState().showTool(recentTool)
        if (recentFiles) useFiles.getState().setOpen(true)
        if (recentSideChat && currentSideChat(useCodex.getState())?.draftId === recent?.sideDraftId) useCodex.getState().openSideChat()
        if (recentPreview) restoreBrowserPreview(recentPreview)
      })
    } else {
      // 没有可恢复的面板时以工具列宽度展开选择页，在侧栏里挑功能。
      updateLayout(() => {
        showWorkspaceDock()
        useDock.getState().showPicker()
      })
    }
  }

  const pinnedItems = items.filter(({ id }) => id !== 'sideChat' && pinned.includes(id))
  const label = expanded ? t('收起右侧面板') : canRestore ? t('展开右侧面板') : t('选择右侧面板')
  return (
    <div className="qn-toolbar mr-2 flex shrink-0 items-center rounded-md bg-qn-chrome" data-no-drag>
      {/* 右侧展开后由面板标签条负责切换，避免两排重复的图标。 */}
      {!expanded && pinnedItems.length > 0 && (
        <div className="flex items-center max-md:hidden" role="group" aria-label={t('固定的面板')}>
          {pinnedItems.map((item) => (
            <IconButton key={item.id} className="h-7 w-7 rounded-md" tooltipSide="bottom" aria-pressed={item.checked}
              label={item.hint ? t('{label}（{hint}）', { label: item.label, hint: item.hint }) : item.label}
              onClick={(event) => {
                // 展开后快捷按钮会卸载，将焦点留在标题栏的面板开关上。
                if (document.activeElement === event.currentTarget) toggleRef.current?.focus()
                select(item.id, item.checked)
              }}>
              {item.icon}
            </IconButton>
          ))}
          <span className="mx-1 h-4 w-px bg-qn-border" aria-hidden />
        </div>
      )}
      <Menu>
        <IconButton ref={toggleRef} id="qn-right-panel-toggle" label={label} tooltipSide="bottom" aria-expanded={expanded}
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
        <MenuContent align="end">
          {items.map((item, index) => [
            item.group === 'chat' && items[index - 1]?.group === 'tool' && <MenuSeparator key={`${item.id}-separator`} />,
            <RightPanelMenuItem key={item.id} item={item} onSelect={() => select(item.id, item.checked)} />,
          ])}
          <MenuSeparator />
          <MenuSub>
            <MenuSubTrigger icon={<Pin size={15} aria-hidden />}>{t('固定到标题栏')}</MenuSubTrigger>
            <MenuSubContent>
              {rightPanelMeta().map(({ id, icon, label }) => {
                if (id === 'sideChat') return null
                const on = pinned.includes(id)
                return (
                  <MenuItem key={id} role="menuitemcheckbox" aria-checked={on} icon={icon}
                    hint={<span className="flex w-4 justify-center">{on && <Check size={14} aria-hidden />}</span>}
                    // 保持子菜单打开，方便连续勾选。
                    onSelect={(event) => { event.preventDefault(); useDock.getState().togglePinned(id) }}>
                    {label}
                  </MenuItem>
                )
              })}
            </MenuSubContent>
          </MenuSub>
        </MenuContent>
      </Menu>
    </div>
  )
}
