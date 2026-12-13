import { FolderOpen, MessageSquare, PanelLeft, Terminal } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { AgentKind } from '@qn/protocol'
import { useAgentTerminals } from '../../features/terminal/agentTerminals'
import { collapseTerminal, currentTerminalScope, TERMINAL_SHORTCUT, useTerminalDock, useTerminalDockExpanded, useTerminalDockOpen } from '../../features/terminal/dockState'
import { windowControlsSide } from '../../lib/layout'
import { transitionLayout } from '../../lib/viewTransition'
import { useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { useDock } from '../../store/dock'
import { useUi } from '../../store/ui'
import { RateLimitBadge } from '../RateLimitBadge'
import { IconButton } from '../ui'
import { Logo } from './Logo'
import { RightPanelControls } from './RightPanelControls'

/**
 * 工作区标题栏左侧是侧栏开关、品牌、视图分段和终端，右侧是 Agent 额度和右侧面板开关。
 * 会话标题不放这里，放主区顶栏，这样侧栏收起/展开时标题位置不跳。
 * 目标名不进胶囊：额度属于 Agent 账号，目标已在侧栏和输入框环境行显示。
 */
/** 终端最大化时主区显示的是当前终端里的 Agent，额度胶囊跟随它，而不是主聊所选 Agent。 */
function useExpandedTerminalAgent(): { targetId: string; agent: AgentKind } | null {
  const scope = useCodex(currentTerminalScope)
  const targetId = useCodex((s) => s.currentTargetId)
  const termId = useTerminalDock((s) => s.openScopes.has(scope) && s.preferences[scope]?.expanded === true
    ? s.preferences[scope]?.activeId : undefined)
  const agent = useAgentTerminals((s) => targetId && termId
    ? s.entries[targetId]?.find((entry) => entry.termId === termId)?.kind : undefined)
  return targetId && agent ? { targetId, agent } : null
}

export function TitleBar({ showWorkspace = true }: { showWorkspace?: boolean }) {
  const view = useDock((s) => s.view)
  const collapsed = useUi((s) => s.sidebarCollapsed)
  const toggleSidebar = useUi((s) => s.toggleSidebar)
  const selectedId = useTargets((s) => s.selectedId)
  const chatAgent = useCodex((s) => s.currentAgent)
  const terminalAgent = useExpandedTerminalAgent()
  const agent = terminalAgent?.agent ?? chatAgent
  const quotaTarget = terminalAgent?.targetId ?? selectedId
  const terminalOpen = useTerminalDockOpen()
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
      <div className="ml-1.5 flex shrink-0 items-center gap-2">
        <Logo size={16} />
        <span className="font-semibold tracking-wide text-qn-text">QingCode</span>
      </div>

      {showWorkspace && (
        <nav aria-label={t('工作视图')} className="qn-toolbar ml-2 flex shrink-0 gap-0.5 rounded-lg bg-qn-sidebar p-0.5" data-no-drag>
          {(['chat', 'files'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={view === mode || (view === 'preview' && mode === 'chat')}
              className="qn-press flex items-center gap-1.5 rounded-md px-2.5 py-0.5 text-qn-muted hover:text-qn-text"
              onClick={() => transitionLayout('view', () => {
                if (terminalExpanded) {
                  collapseTerminal()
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
          <RateLimitBadge targetId={quotaTarget} agent={agent} />
        </div>
      )}

      <RightPanelControls showWorkspace={showWorkspace} />
      {side === 'right' && <div className="qn-wco-spacer" />}
    </header>
  )
}
