// 打开文件/差异的进程内总线：聊天、Git 面板、文件树只调用这里，
// 文件查看面板（T18）订阅并负责展示，各功能互不直接依赖。

export type OpenFileRequest = {
  targetId: string
  /** 绝对路径，或由文件查看器按目标机主目录展开的 ~/ 路径。 */
  path: string
  /** 1 起始 */
  line?: number
  column?: number
  /** 从预览入口打开文件时优先显示预览。 */
  preview?: boolean
  /** 来自对话链接：文件不存在时到同一仓库的其他工作区查找。 */
  searchWorktrees?: boolean
}

export type OpenDiffRequest = {
  targetId: string
  /** 绝对路径 */
  path: string
  /** 仓库内任意目录，供 git.* 使用 */
  cwd: string
  /**
   * worktree：HEAD ↔ 工作区（默认）；unstaged：暂存区 ↔ 工作区；staged：HEAD ↔ 暂存区；
   * commit：该提交相对父提交（需 commit）
   */
  mode?: 'worktree' | 'unstaged' | 'staged' | 'commit'
  commit?: string
  diff?: string
  title?: string
}

/** 一轮里改动过的一个文件。 */
export type ReviewFile = {
  /** 绝对路径 */
  path: string
  /** 只有命令写入、没有记录的文件不知道类型。 */
  kind?: 'add' | 'update' | 'delete'
  /** 本轮对它的全部改动，按先后排列。有一处没记录到内容时不提供，改为读取与 HEAD 的差异。 */
  diff?: string
  /** 只记录到一部分时的内容，读不到 HEAD 差异时显示。 */
  partialDiff?: string
  /** 没有 diff 时给出改动它的次数，变化后重新读取与 HEAD 的差异。 */
  changes?: number
  /** diff 里的行号来自真实文件。 */
  numbered?: boolean
}

/** 在一个标签里连续查看一个对话的全部改动。同一目录只保留一个审阅标签。 */
export type OpenReviewRequest = {
  targetId: string
  cwd: string
  /** 对话的标识。审阅打开期间，该对话的新改动会补进来。 */
  chat: string
  files: readonly ReviewFile[]
  /** 先定位到这个文件 */
  path?: string
}

export type OpenRequest = ({ kind: 'file' } & OpenFileRequest) | ({ kind: 'diff' } & OpenDiffRequest) | ({ kind: 'review' } & OpenReviewRequest)

type Listener = (req: OpenRequest) => void
const listeners = new Set<Listener>()

export function subscribeOpen(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function openFile(req: OpenFileRequest): void {
  for (const listener of listeners) listener({ kind: 'file', ...req })
}

export function openDiff(req: OpenDiffRequest): void {
  for (const listener of listeners) listener({ kind: 'diff', ...req })
}

export function openReview(req: OpenReviewRequest): void {
  for (const listener of listeners) listener({ kind: 'review', ...req })
}
