import { terminalScope, useTerminalDock } from '../../features/terminal/dockState'
import { closeBrowserPreview, openBrowserPreview } from '../../store/browserPreview'
import { useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'

// 标题栏右侧面板按钮与工具列选择页共用的布局切换。

export function collapseTerminal() {
  const { currentTargetId, currentCwd } = useCodex.getState()
  const terminal = useTerminalDock.getState()
  const scope = terminalScope(currentTargetId, currentCwd)
  if (terminal.open && terminal.preferences[scope]?.expanded) terminal.remember(scope, { expanded: false })
}

export function showChat() {
  collapseTerminal()
  closeBrowserPreview()
  useDock.getState().setView('chat')
}

export function showBrowser(targetId: string | null, cwd: string | null) {
  showChat()
  openBrowserPreview(targetId, cwd)
}
