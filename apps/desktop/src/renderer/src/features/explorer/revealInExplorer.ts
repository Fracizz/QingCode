import { showWorkspaceDock } from '../../components/shell/rightPanelActions'
import { transitionLayout } from '../../lib/viewTransition'
import { useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { isTerminalDockExpanded } from '../terminal/dockState'
import { useExplorer } from './explorerStore'
import { isWithinPath, toWorkspaceRoot } from './treeModel'

/** 资源管理器只显示当前项目，其他项目和项目外的路径不提供定位。 */
export function canRevealInExplorer(targetId: string, path: string): boolean {
  const { currentTargetId, currentCwd } = useCodex.getState()
  return !!currentCwd && targetId === currentTargetId && isWithinPath(toWorkspaceRoot(path), toWorkspaceRoot(currentCwd))
}

/** 打开资源管理器，展开上级目录并选中文件或文件夹。 */
export function revealInExplorer(targetId: string, path: string): void {
  const { currentCwd } = useCodex.getState()
  if (!currentCwd || !canRevealInExplorer(targetId, path)) return
  useExplorer.getState().actions.requestReveal(targetId, toWorkspaceRoot(currentCwd), toWorkspaceRoot(path))
  const { view, toggleTool, showTool } = useDock.getState()
  // 项目文件视图自带目录导航；终端最大化时该视图被盖住，改用右侧工具列。
  if (view === 'files' && !isTerminalDockExpanded()) toggleTool('explorer')
  else if (view === 'chat') showTool('explorer')
  else transitionLayout('content', () => {
    showWorkspaceDock()
    useDock.getState().showTool('explorer')
  })
}
