import type { FsReadResult } from '@qn/protocol'
import { isMermaidPath } from '@qn/codex-client/browser/mermaidPreview'
import { isHomePath, isHtmlPath, isMarkdownPath, projectPathKey, t, translateMessage } from '@qn/codex-client'
import type { OpenDiffRequest, OpenRequest, ReviewFile } from '../workspace/openers'
import { basename, csvDelimiter, dirname } from './fileLinks'
import { applyDiskText, type Eol } from './editModel'

export type TabStatus = 'loading' | 'ready' | 'error'
export type DiffMode = NonNullable<OpenDiffRequest['mode']>
export type TabView = 'source' | 'preview'

/** 文件与差异共用一种标签，避免两套数组同步；未用到的字段留默认值。 */
export type Tab = {
  id: string
  kind: 'file' | 'diff'
  targetId: string
  path: string
  cwd?: string
  title: string
  line?: number
  column?: number
  /** 每个定位请求有独立标识，重复打开同一行也能重新定位。 */
  locationRequestId?: string
  mode?: DiffMode
  commit?: string
  /** 有值表示这是本轮改动的审阅标签，path 为项目目录。 */
  review?: { chat: string; files: readonly ReviewFile[]; focusPath?: string }
  status: TabStatus
  /** 每次发起 IO 自增，结果回来时比对，丢弃过期响应。 */
  revision: number
  busy?: boolean
  /** 编辑器内部文本（统一 \n 换行）。 */
  content: string
  /** 上次写盘/载入的文本，content 与之不等即 dirty。 */
  savedText: string
  dirty: boolean
  eol: Eol
  /** 有未保存改动时磁盘又发生变化；只提示不自动覆盖。 */
  diskChanged: boolean
  saving?: boolean
  saveError?: string
  encoding: 'utf8' | 'base64' | null
  /** 源文件带 BOM / 是 UTF-16：保存时原样传回 fs.write，避免改掉文件编码。 */
  bom?: boolean
  sourceEncoding?: 'utf16le' | 'utf16be'
  size: number
  mtimeMs: number
  offset: number
  loadedBytes: number
  truncated: boolean
  binary: boolean
  diff: string
  diffTruncated?: boolean
  sourceDiff?: string
  view: TabView
  error?: string
  errorCode?: string
  notice?: string
  searchWorktrees?: boolean
}

/** 标签上显示的名称和所在目录。审阅标签的路径是项目目录。 */
export function tabLabel(tab: Pick<Tab, 'path' | 'review'>): { name: string; directory: string } {
  return tab.review ? { name: t('本轮改动'), directory: basename(tab.path) }
    : { name: basename(tab.path) || tab.path, directory: basename(dirname(tab.path)) }
}

export function diffModeLabel(mode: DiffMode, commit?: string): string {
  switch (mode) {
    case 'unstaged':
      return t('未暂存')
    case 'staged':
      return t('暂存区对比')
    case 'commit':
      return commit ? t('提交 {hash}', { hash: commit.slice(0, 7) }) : t('提交对比')
    default:
      return t('与 HEAD 对比')
  }
}

/** 文件按 targetId+path 复用；差异再按 mode+commit 复用。 */
export function tabKeyOf(tab: Pick<Tab, 'kind' | 'targetId' | 'path' | 'mode' | 'commit' | 'review'>): string {
  return JSON.stringify([
    tab.review ? 'review' : tab.kind,
    tab.targetId,
    tab.kind === 'file' && isHtmlPath(tab.path) ? projectPathKey(tab.path) : tab.path,
    tab.kind === 'diff' ? (tab.mode ?? 'worktree') : '',
    tab.kind === 'diff' ? (tab.commit ?? '') : '',
  ])
}

export function createTab(req: OpenRequest, id: string): Tab {
  const path = req.kind === 'review' ? req.cwd : req.path
  const tab: Tab = {
    id,
    kind: req.kind === 'file' ? 'file' : 'diff',
    targetId: req.targetId,
    path,
    cwd: req.kind === 'file' ? dirname(path) : req.cwd,
    title: basename(path) || path,
    status: 'loading',
    revision: 1,
    content: '',
    savedText: '',
    dirty: false,
    eol: '\n',
    diskChanged: false,
    encoding: null,
    size: 0,
    mtimeMs: 0,
    offset: 0,
    loadedBytes: 0,
    truncated: false,
    binary: false,
    diff: '',
    view: req.kind === 'file' && (isMarkdownPath(req.path) || (!req.line && (isHtmlPath(req.path) || isMermaidPath(req.path) || csvDelimiter(req.path) !== null)))
      ? 'preview' : 'source',
  }
  if (req.kind === 'file') {
    if (req.line !== undefined) {
      tab.line = req.line
      tab.locationRequestId = id
    }
    if (req.column !== undefined) tab.column = req.column
    if (req.searchWorktrees) tab.searchWorktrees = true
    return tab
  }
  if (req.kind === 'review') {
    tab.title = t('本轮改动')
    tab.status = 'ready'
    tab.review = { chat: req.chat, files: req.files, ...(req.path ? { focusPath: req.path } : {}) }
    tab.locationRequestId = id
    return tab
  }
  const mode: DiffMode = req.mode ?? 'worktree'
  tab.mode = mode
  if (req.commit) tab.commit = req.commit
  if (req.diff) tab.sourceDiff = req.diff
  tab.title = req.title ?? `${tab.title} · ${diffModeLabel(mode, req.commit)}`
  return tab
}

/** 回复流式更新时会反复汇总本轮改动，内容没变就不触发审阅重新渲染。 */
export function sameReviewFiles(left: readonly ReviewFile[], right: readonly ReviewFile[]): boolean {
  return left.length === right.length && left.every((file, index) => {
    const other = right[index]!
    return file.path === other.path && file.kind === other.kind && file.diff === other.diff
      && file.partialDiff === other.partialDiff && file.changes === other.changes && file.numbered === other.numbered
  })
}

export type UpsertResult = {
  tabs: Tab[]
  id: string
  /** 新标签，需要发起读取/取 diff。 */
  created: boolean
  /** 原有标签处于错误态，需要重试。 */
  retry: boolean
}

export function upsertTab(tabs: Tab[], incoming: Tab, forcePreview = false): UpsertResult {
  const key = tabKeyOf(incoming)
  const index = tabs.findIndex((tab) => tabKeyOf(tab) === key)
  const existing = index >= 0 ? tabs[index] : undefined
  if (!existing) return { tabs: [...tabs, incoming], id: incoming.id, created: true, retry: false }
  // 错误态且有本地改动时不重试读取，避免重新打开同一文件丢掉未保存编辑。
  const retry = existing.status === 'error' && !existing.dirty
  // 重新打开 Markdown 时使用预览。标签切换由 activate 处理，保留用户手动选择的视图。
  const markdown = incoming.kind === 'file' && isMarkdownPath(incoming.path)
  const view = markdown || incoming.line !== undefined || (forcePreview && incoming.view === 'preview')
    ? incoming.view : existing.view
  const merged: Tab = {
    ...existing,
    view,
    cwd: incoming.cwd ?? existing.cwd,
    ...(markdown || incoming.line !== undefined ? {
      line: incoming.line,
      column: incoming.column,
      locationRequestId: incoming.locationRequestId,
    } : {}),
    sourceDiff: incoming.sourceDiff ?? existing.sourceDiff,
    // 重新打开审阅时，读取自 HEAD 的差异也要更新。
    ...(incoming.review ? {
      review: incoming.review, locationRequestId: incoming.locationRequestId, revision: existing.revision + 1,
    } : {}),
    title: incoming.title || existing.title,
    ...(retry
      ? { status: 'loading' as TabStatus, revision: existing.revision + 1, error: undefined, errorCode: undefined }
      : {}),
  }
  const next = [...tabs]
  next[index] = merged
  return { tabs: next, id: existing.id, created: false, retry }
}

/** 主目录展开或切到另一工作区后，复用实际路径已有的标签和未保存的编辑。 */
export function relocateTab(tabs: Tab[], id: string, path: string, forcePreview = false): UpsertResult | null {
  const tab = tabs.find((item) => item.id === id)
  if (!tab) return null
  const moved: Tab = { ...tab, path, cwd: dirname(path), title: basename(path) || path, busy: false }
  if (!isHomePath(tab.path)) {
    moved.searchWorktrees = undefined
    moved.notice = t('会话目录中没有该文件，已打开同一仓库另一个工作区中的文件：{path}', { path })
  }
  const merged = upsertTab(tabs.filter((item) => item.id !== id), moved, forcePreview)
  return merged.created ? { ...merged, tabs: tabs.map((item) => (item.id === id ? moved : item)) } : merged
}

export function closeTab(
  tabs: Tab[],
  activeId: string | null,
  id: string,
): { tabs: Tab[]; activeId: string | null } {
  const index = tabs.findIndex((tab) => tab.id === id)
  if (index < 0) return { tabs, activeId }
  const next = tabs.filter((tab) => tab.id !== id)
  const active = activeId === id ? (next[Math.min(index, next.length - 1)]?.id ?? null) : activeId
  return { tabs: next, activeId: active }
}

/** 合并首读/续读结果；utf8 续读时拼接，并同步重建编辑态（换行、mtime、dirty）。 */
export function mergeRead(tab: Tab, result: FsReadResult, append: boolean): Tab {
  const raw = append ? tab.content + result.content : result.content
  const base = applyDiskText(tab, raw, result.mtimeMs)
  return {
    ...base,
    status: 'ready',
    busy: false,
    encoding: result.encoding,
    // 续读（append）沿用首段读到的编码信息。
    bom: append ? tab.bom : result.bom,
    sourceEncoding: append ? tab.sourceEncoding : result.sourceEncoding,
    size: result.size,
    offset: result.offset,
    loadedBytes: result.offset + result.length,
    truncated: result.truncated,
    binary: result.binary,
    error: undefined,
    errorCode: undefined,
  }
}

const ERROR_TEXT: Record<string, string> = {
  not_found: t('文件不存在'),
  permission: t('没有权限读取该文件'),
  too_large: t('文件过大，无法完整读取'),
  conflict: t('文件已被外部修改，请刷新'),
  params: t('路径参数无效'),
  exists: t('目标已存在'),
  not_empty: t('目录非空'),
  not_repo: t('当前目录不是 Git 仓库'),
  git_missing: t('目标机器上未安装 git'),
  git_failed: t('git 命令执行失败'),
  auth_required: t('远端需要认证，请在远端配置 ssh-agent 或凭据助手'),
  not_connected: t('目标尚未连接，请先连接'),
  unknown_method: t('server 不支持该操作，请升级到新版本'),
  method: t('server 不支持该操作，请升级到新版本'),
  not_implemented: t('后端功能尚未接入，当前版本暂不可用'),
  invalid_params: t('请求参数无效'),
  internal: t('操作失败'),
}

export function errorCodeOf(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const code = (err as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return ''
}

/** 错误码优先给固定中文文案；未知错误才附带后端原始信息（截断，避免刷屏）。 */
export function errorMessage(err: unknown, fallback = t('操作失败')): string {
  const code = errorCodeOf(err)
  const mapped = ERROR_TEXT[code]
  if (mapped) {
    if (code === 'git_failed') {
      const detail = err instanceof Error ? err.message : ''
      return detail ? t('{fallback}：{detail}', { fallback: mapped, detail: translateMessage(detail).slice(0, 200) }) : mapped
    }
    return mapped
  }
  const detail = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  return detail ? t('{fallback}：{detail}', { fallback, detail: translateMessage(detail).slice(0, 200) }) : fallback
}

export function failedTab(tab: Tab, err: unknown, fallback: string): Tab {
  const code = errorCodeOf(err)
  // 文件打开后才消失：保留的文字已不在磁盘上，需要说明，避免误认为是当前内容。
  const removed = tab.kind === 'file' && code === 'not_found' && tab.content !== ''
  return {
    ...tab,
    status: 'error',
    busy: false,
    saving: false,
    error: removed ? t('文件已被删除或移动，下面是上次读取的内容') : errorMessage(err, fallback),
    errorCode: code || undefined,
  }
}

/** fs.changed 事件 payload → 路径列表；脏数据直接忽略。 */
export function changedPaths(payload: unknown): string[] {
  if (typeof payload !== 'object' || payload === null) return []
  const paths = (payload as { paths?: unknown }).paths
  if (!Array.isArray(paths)) return []
  return paths.filter((item): item is string => typeof item === 'string' && item !== '')
}

/** 供总管合并登记 fs.watch：已打开的文件标签路径去重。 */
export function watchPaths(tabs: Tab[], targetId: string): string[] {
  const paths = new Set<string>()
  for (const tab of tabs) {
    if (tab.kind === 'file' && tab.targetId === targetId && !isHomePath(tab.path)) paths.add(tab.path)
  }
  return [...paths]
}

/** 所有目标的文件标签集合指纹：只有增删标签才需要重新登记 fs.watch。 */
export function watchKey(tabs: Tab[]): string {
  const keys = new Set<string>()
  for (const tab of tabs) {
    if (tab.kind === 'file' && !isHomePath(tab.path)) keys.add(`${tab.targetId}\u0000${tab.path}`)
  }
  return [...keys].sort().join('\n')
}

/** Windows 路径大小写/分隔符不敏感，POSIX 严格区分；仅用于 fs.changed 匹配。 */
export function pathWatchKey(path: string): string {
  const windows = /^[A-Za-z]:[\\/]/.test(path) || path.includes('\\')
  return windows ? path.replace(/\//g, '\\').toLowerCase() : path
}

/** 续读后改口显示已加载量，避免大文件提示与实际内容不符。 */
export function loadedLabel(loadedBytes: number): string {
  const limit = 2 * 1024 * 1024
  if (!Number.isFinite(loadedBytes) || loadedBytes <= limit) return t('仅显示前 2 MiB')
  return t('已加载 {size} MiB', { size: (loadedBytes / (1024 * 1024)).toFixed(1) })
}
