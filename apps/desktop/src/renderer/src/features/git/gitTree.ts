import type { GitFileStatus } from '@qn/protocol'

// 变更列表的两种排布：按目录分组的树，或沿用状态顺序的平铺路径。

export type GitTreeDir = {
  kind: 'dir'
  /** 相对仓库根。合并后的目录链取最内层目录 */
  path: string
  /** 单子目录链合并显示，如 apps/desktop/src */
  name: string
  children: GitTreeNode[]
  /** 目录内的全部文件数，含子目录 */
  fileCount: number
}
export type GitTreeNode = GitTreeDir | { kind: 'file'; name: string; file: GitFileStatus }

export type GitListRow =
  | { kind: 'dir'; path: string; name: string; depth: number; collapsed: boolean; fileCount: number }
  | { kind: 'file'; name: string; depth: number; file: GitFileStatus }

type DirBuilder = { dirs: Map<string, DirBuilder>; files: GitFileStatus[] }

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
const byName = (a: { name: string }, b: { name: string }): number =>
  collator.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

/** 未跟踪的嵌套仓库以 / 结尾，没有可展开的内容，按一个条目显示。 */
function nameStart(path: string): number {
  return path.lastIndexOf('/', path.length - 2) + 1
}

function toNodes(dir: DirBuilder, parent: string): GitTreeNode[] {
  const dirs = [...dir.dirs].map(([segment, child]): GitTreeDir => {
    let name = segment
    let current = child
    while (current.files.length === 0 && current.dirs.size === 1) {
      const [nextSegment, next] = [...current.dirs][0]!
      name += `/${nextSegment}`
      current = next
    }
    const path = parent + name
    const children = toNodes(current, `${path}/`)
    const fileCount = children.reduce((sum, node) => sum + (node.kind === 'dir' ? node.fileCount : 1), 0)
    return { kind: 'dir', path, name, children, fileCount }
  })
  const files = dir.files.map((file) => ({ kind: 'file' as const, name: file.path.slice(nameStart(file.path)), file }))
  return [...dirs.sort(byName), ...files.sort(byName)]
}

/** 目录在前、文件在后，各自按名称排序，与资源管理器一致。 */
export function buildGitTree(files: GitFileStatus[]): GitTreeNode[] {
  const root: DirBuilder = { dirs: new Map(), files: [] }
  for (const file of files) {
    let dir = root
    const start = nameStart(file.path)
    // Git 路径只用 / 分隔，反斜杠可能是 POSIX 文件名的一部分。
    for (const segment of start > 0 ? file.path.slice(0, start - 1).split('/') : []) {
      let next = dir.dirs.get(segment)
      if (!next) dir.dirs.set(segment, next = { dirs: new Map(), files: [] })
      dir = next
    }
    dir.files.push(file)
  }
  return toNodes(root, '')
}

/** 展平成可见行。折叠的目录只留自身一行。 */
export function treeRows(nodes: GitTreeNode[], isCollapsed: (path: string) => boolean): GitListRow[] {
  const rows: GitListRow[] = []
  const visit = (list: GitTreeNode[], depth: number): void => {
    for (const node of list) {
      if (node.kind === 'file') {
        rows.push({ kind: 'file', name: node.name, depth, file: node.file })
        continue
      }
      const { path, name, fileCount } = node
      const collapsed = isCollapsed(path)
      rows.push({ kind: 'dir', path, name, depth, collapsed, fileCount })
      if (!collapsed) visit(node.children, depth + 1)
    }
  }
  visit(nodes, 0)
  return rows
}

export function flatRows(files: GitFileStatus[]): GitListRow[] {
  return files.map((file) => ({ kind: 'file', name: fileLabel(file), depth: 0, file }))
}

export function fileLabel(file: GitFileStatus): string {
  return file.origPath ? `${file.origPath} → ${file.path}` : file.path
}

/** 分批渲染时还没显示的文件数。折叠目录里的文件计入，展开的目录由其子行计数。 */
export function remainingFiles(rows: GitListRow[], shown: number): number {
  let count = 0
  for (let i = shown; i < rows.length; i += 1) {
    const row = rows[i]!
    if (row.kind === 'file') count += 1
    else if (row.collapsed) count += row.fileCount
  }
  return count
}

const VIEW_KEY = 'qn-git-view'

export type GitListView = 'tree' | 'flat'

export function readListView(): GitListView {
  try {
    return localStorage.getItem(VIEW_KEY) === 'flat' ? 'flat' : 'tree'
  } catch {
    return 'tree'
  }
}

export function saveListView(view: GitListView): void {
  try {
    localStorage.setItem(VIEW_KEY, view)
  } catch {
    // 存储不可用时只在本次使用中生效。
  }
}
