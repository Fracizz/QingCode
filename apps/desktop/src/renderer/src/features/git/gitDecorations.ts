import type { GitFileStatus, GitStatusResult } from '@qn/protocol'
import { t } from '@qn/codex-client'
import { detectPathStyle, pathKey, type PathStyle } from '../explorer/treeModel'
import { isConflict, joinRepoPath, statusInfo, type StatusTone } from './gitModel'

/** 文件树上的 Git 标识。letter 为空表示目录汇总，界面用圆点展示。 */
export type GitDecoration = { letter: string; label: string; tone: StatusTone }
export type GitDecorations = {
  /** key 由 pathKey 生成：文件，以及作为整体出现的子模块、嵌套仓库。 */
  entries: ReadonlyMap<string, GitDecoration>
  /** 内部有改动的目录，含仓库根与中间各级。 */
  folders: ReadonlyMap<string, GitDecoration>
  style: PathStyle
}

type FolderLevel = 1 | 2 | 3

/** 工作区状态更接近用户眼前的内容，优先于暂存区。 */
function fileLetter(file: GitFileStatus): string {
  if (isConflict(file)) return 'U'
  const worktree = file.worktree.trim()
  const letter = worktree && worktree !== '.' ? worktree : file.index.trim()
  return letter === '.' || letter === '!' ? '' : letter
}

function folderLevel(letter: string): FolderLevel {
  if (letter === 'U') return 3
  return letter === '?' || letter === 'A' || letter === 'C' ? 1 : 2
}

function folderDecoration(level: FolderLevel): GitDecoration {
  if (level === 3) return { letter: '', label: t('包含冲突'), tone: 'danger' }
  // 目录里只是删了文件也按普通改动着色，红色留给冲突。
  return { letter: '', label: t('包含更改'), tone: level === 2 ? 'warn' : 'ok' }
}

/** 一次算好整仓标识，虚拟列表渲染每行时只做查表。 */
export function buildGitDecorations(status: GitStatusResult): GitDecorations {
  const style = detectPathStyle(status.root)
  const rootKey = pathKey(status.root, style)
  const entries = new Map<string, GitDecoration>()
  const levels = new Map<string, FolderLevel>()

  const markParents = (key: string, level: FolderLevel): void => {
    let current = key
    while (current !== rootKey) {
      const parent = current.slice(0, current.lastIndexOf('/')) || '/'
      // 上级的级别不低于下级，遇到已标记的目录即可停止。
      if (parent === current || (levels.get(parent) ?? 0) >= level) return
      levels.set(parent, level)
      current = parent
    }
  }

  for (const file of status.files) {
    const letter = fileLetter(file)
    if (!letter) continue
    const key = pathKey(joinRepoPath(status.root, file.path), style)
    // 已删除的文件不在树里；取消跟踪后仍留在磁盘的文件另有一条 '?' 记录。
    if (letter !== 'D') {
      const { label, tone } = statusInfo(letter)
      entries.set(key, { letter, label, tone })
    }
    const level = folderLevel(letter)
    markParents(key, level)
    // 重命名会从原目录移走文件，复制不会。
    if (file.origPath && (file.index === 'R' || file.worktree === 'R')) {
      markParents(pathKey(joinRepoPath(status.root, file.origPath), style), 2)
    }
  }

  const folders = new Map<string, GitDecoration>()
  for (const [key, level] of levels) folders.set(key, folderDecoration(level))
  return { entries, folders, style }
}

export function decorationFor(decorations: GitDecorations | null, path: string): GitDecoration | undefined {
  if (!decorations) return undefined
  const key = pathKey(path, decorations.style)
  return decorations.entries.get(key) ?? decorations.folders.get(key)
}
