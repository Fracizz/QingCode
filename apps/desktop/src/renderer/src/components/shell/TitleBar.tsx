import { FolderOpen, MessageSquare, PanelLeft, Terminal } from 'lucide-react'
import { t } from '@qn/codex-client'
import { TERMINAL_SHORTCUT, terminalScope, useTerminalDock, useTerminalDockExpanded } from '../../features/terminal/dockState'
import { windowControlsSide } from '../../lib/layout'
import { transitionLayout } from '../../lib/viewTransition'
import { useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { useDock } from '../../store/dock'
import { useUi } from '../../store/ui'
import { RateLimitBadge } from '../RateLimitBadge'
import { IconButton } from '../ui'
import { Logo } from './Logo'

/**
 * 自绘标题栏（参考 Codex Windows 版）：通栏一条，左侧侧栏开关 + Logo + 视图分段 | 终端，右侧"Agent · 额度"胶囊，最右给系统窗口按钮留位。
 * 会话标题不放这里，放主区顶栏，这样侧栏收起/展开时标题位置不跳。
 * 目标名不进胶囊：额度属于 Agent 账号，目标已在侧栏和输入框环境行显示。
 */
export function TitleBar({ showWorkspace = true }: { showWorkspace?: boolean }) {
  const view = useDock((s) => s.view)
  const collapsed = useUi((s) => s.sidebarCollapsed)
  const toggleSidebar = useUi((s) => s.toggleSidebar)
  const selectedId = useTargets((s) => s.selectedId)
  const agent = useCodex((s) => s.currentAgent)
  const terminalOpen = useTerminalDock((s) => s.open)
  const terminalExpanded = useTerminalDockExpanded()

  const side = windowControlsSide(window.qn?.platform)

  return (
    <header
      className="qn-toolbar qn-drag qn-enter qn-vt-titlebar relative z-30 flex h-[38px] shrink-0 items-center gap-1 bg-qn-chrome pl-2 text-ui select-none"
      style={{ ['--qn-enter-order' as string]: 0 }}
    >
      {side === 'left' && <div className="qn-traffic-spacer" />}
      {showWorkspace && (
        <IconButton
          label={collapsed ? t('展开侧栏 (Ctrl+B)') : t('收起侧栏 (Ctrl+B)')}
          className="h-7 w-7"
          // 侧栏展开是常态，不用 aria-pressed，避免按钮长期高亮；状态由标签文案说明。
          onClick={toggleSidebar}
        >
          <PanelLeft size={16} strokeWidth={1.6} />
        </IconButton>
      )}
      {/* 工作时品牌名没有信息量，只留 Logo，让视图切换贴近侧栏开关；无工作区的页面仍显示完整品牌。 */}
      <div className="ml-1.5 flex items-center gap-2">
        <Logo size={16} />
        <span className={showWorkspace ? 'sr-only' : 'font-semibold tracking-wide text-qn-text'}>QingCode</span>
        <span className={showWorkspace ? 'sr-only' : 'rounded-md bg-qn-brand/10 px-1 text-ui-xs leading-4 text-qn-text'}>Next</span>
      </div>

      {showWorkspace && (
        <nav aria-label={t('工作视图')} className="qn-toolbar ml-3 flex shrink-0 gap-0.5 rounded-lg bg-qn-sidebar p-0.5" data-no-drag>
          {(['chat', 'files'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={view === mode}
              className="qn-press flex items-center gap-1.5 rounded-md px-2.5 py-0.5 text-qn-muted hover:text-qn-text"
              onClick={() => transitionLayout('view', () => {
                if (terminalExpanded) {
                  const { currentTargetId, currentCwd } = useCodex.getState()
                  useTerminalDock.getState().remember(terminalScope(currentTargetId, currentCwd), { expanded: false })
                  useDock.getState().setView(mode)
                } else {
                  useDock.getState().toggleView(mode)
                }
              })}
            >
              {mode === 'chat' ? <MessageSquare size={13} /> : <FolderOpen size={13} />}
              {mode === 'chat' ? t('对话') : t('文件')}
            </button>
          ))}
        </nav>
      )}
      {/* 分隔线区分"切视图"（互斥）与"开面板"（开关），避免终端被当成第三个视图。 */}
      {showWorkspace && <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-qn-border" />}
      {showWorkspace && (
        <IconButton
          id="qn-terminal-toggle"
          label={t('终端（{shortcut}）', { shortcut: TERMINAL_SHORTCUT })}
          tooltipSide="bottom"
          aria-expanded={terminalOpen}
          aria-controls={terminalOpen ? 'qn-terminal-panel' : undefined}
          className="h-7 w-auto gap-1.5 rounded-md px-2 text-ui-sm"
          onClick={useTerminalDock.getState().toggle}
        >
          <Terminal size={14} aria-hidden />
          {t('终端')}
        </IconButton>
      )}
      <div className="flex-1" />

      {showWorkspace && (
        <div className="flex shrink-0 items-center pr-2" data-no-drag>
          <RateLimitBadge targetId={selectedId} agent={agent} />
        </div>
      )}

      {side === 'right' && <div className="qn-wco-spacer" />}
    </header>
  )
}
