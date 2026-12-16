import { collapseTerminal } from '../../features/terminal/dockState'
import { closeBrowserPreview, openBrowserPreview } from '../../store/browserPreview'
import { useDock } from '../../store/dock'

// 标题栏右侧面板按钮与工具列选择页共用的布局切换。

export function showChat() {
  collapseTerminal()
  showWorkspaceDock()
}

// 工具列、文件编辑区和浏览器在终端面板旁边，终端最大化时也能并排显示；
// 只切回 chat 视图，不还原终端，避免终端对话时露出主聊的新对话页。
export function showWorkspaceDock() {
  closeBrowserPreview()
  useDock.getState().setView('chat')
}

export function showBrowser(targetId: string | null, cwd: string | null) {
  showWorkspaceDock()
  openBrowserPreview(targetId, cwd)
}
