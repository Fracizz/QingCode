import { PreviewContext } from '../previewContext'
import { useDisplayTargets } from '../devices'
import { getLocale, t, THREAD_LIST_PAGE_SIZE } from '@qn/codex-client'
import { Globe, Archive, ArrowUp, Check, ChevronRight, Copy, Download, Ellipsis, Eye, EyeOff, FileText, Folder, FolderMinus, Pin, PinOff, RotateCw, ShieldCheck, Terminal, X, type LucideIcon } from 'lucide-react'
import type { MobileProjectAction } from '@qn/protocol'
import { useContext, useEffect, useMemo, useState } from 'react'
import { mergeThreadSummaries } from '../agents'
import { browserBuild } from '../browserGateway'
import { getGateway } from '../client'
import { copyWithFeedback } from '../clipboard'
import { cancelProjectDownload, currentDownload, startProjectDownload, subscribeDownload } from '../downloads'
import { joinPath } from '../fileLinks'
import { getWindowNativePort, NativeRequestError } from '../native'
import { folderCrumbs, formatFileTime, parentFolder, projectRpc, type DeviceDownload, type ProjectFile, type ProjectFiles } from '../projectApi'
import { errorCode, friendlyError } from '../state'
import { useApp } from '../store'
import { gatewayAvailable } from '../targetConnection'
import { launchTerminal } from '../terminalLaunch'
import type { Project } from '../types'
import { formatBytes, PROJECT_PREVIEW_MAX_BYTES } from '../viewer'
import { displayPath, threadPreferenceKey, toggleProjectPin, updateWorkspaceProjects, useWorkspace, useWorkspacePreferences, workspaceProjectKey } from '../workspace'
import { BrowserDownloadDialog } from './BrowserDownloadDialog'
import { SearchField } from './SearchField'
import { AgentTag, Button, Dialog, Empty, Loading, LoadingIcon, Note, SheetAction } from './ui'
import { toast } from '../toast'

/** 由调用方追加到项目工具菜单末尾的操作；点击后先关菜单再执行，避免两层弹层叠在一起。 */
export interface ProjectToolAction {
  icon: LucideIcon
  label: string
  onClick: () => void
  disabled?: boolean
}

export function ProjectTools({ project, compact = false, sortable = false, manage = false, terminalShortcut = false, className = 'qn-list-action', actions = [] }: {
  project: Project
  compact?: boolean
  sortable?: boolean
  manage?: boolean
  terminalShortcut?: boolean
  /** 菜单按钮样式：列表行用默认值，页面顶栏传顶栏图标样式。 */
  className?: string
  actions?: readonly ProjectToolAction[]
}) {
  const preview = useContext(PreviewContext)
  const [tool, setTool] = useState<'files' | 'menu' | 'archive' | MobileProjectAction | null>(null)
  const online = useApp(gatewayAvailable)
  const canTrust = useApp((s) => s.agentSettings?.projectTrustOnEdit === true)
  const desktopId = useApp((s) => s.activeId)
  const openTerminal = () => {
    setTool(null)
    if (desktopId) launchTerminal(desktopId, project)
  }
  const pinned = useWorkspacePreferences()?.pinnedProjects?.includes(workspaceProjectKey(project)) ?? false
  return (
    <>
      {!compact && (
        <Button variant="ghost" className="px-2" onClick={() => setTool('files')} aria-label={t('浏览 {name} 的文件', { name: project.name })} title={t('浏览文件')}>
          <Folder size={19} strokeWidth={1.75} aria-hidden />
        </Button>
      )}
      {terminalShortcut && <Button variant="ghost" className={className} onClick={openTerminal}
        aria-label={t('打开项目终端')} aria-haspopup="dialog" title={t('项目终端')}>
        <Terminal size={19} strokeWidth={1.75} aria-hidden />
      </Button>}
      <Button variant="ghost" className={className} data-hold-menu="" onClick={() => setTool('menu')}
        aria-label={t('{name} 的项目工具', { name: project.name })} aria-haspopup="dialog" title={t('项目工具')}>
        <Ellipsis size={19} strokeWidth={1.75} aria-hidden />
      </Button>
      {tool === 'menu' && (
        <Dialog title={project.name} onClose={() => setTool(null)}>
          <p className="qn-mono -mt-1 mb-2 break-all text-xs text-qn-muted">{displayPath(project.path)}</p>
          <div className="qn-sheet-actions">
            <SheetAction icon={Copy} onClick={async ({ currentTarget }) => {
              if (await copyWithFeedback(displayPath(project.path), { from: currentTarget, success: t('已复制路径') })) {
                setTool((current) => current === 'menu' ? null : current)
              }
            }}>{t('复制项目路径')}</SheetAction>
            {desktopId && (
              <SheetAction icon={pinned ? PinOff : Pin} onClick={() => { toggleProjectPin(desktopId, project); setTool(null) }}>
                {pinned ? t('取消置顶（仅此手机）') : t('置顶（仅此手机）')}
              </SheetAction>
            )}
            {compact && <SheetAction icon={Folder} onClick={() => setTool('files')}>{t('浏览项目文件')}</SheetAction>}
            {preview && compact && <SheetAction icon={Globe} onClick={() => { setTool(null); preview() }}>{t('预览开发服务')}</SheetAction>}
            <SheetAction icon={Terminal} onClick={openTerminal}>{t('打开项目终端')}</SheetAction>
            <SheetAction icon={Archive} onClick={() => setTool('archive')}>{t('已归档对话')}</SheetAction>
            {online && canTrust && project.trusted === false &&
              <SheetAction icon={ShieldCheck} onClick={() => setTool('trust')}>{t('信任项目')}</SheetAction>}
            {manage && online && <>
              <SheetAction icon={EyeOff} onClick={() => setTool('hide')}>{t('隐藏项目')}</SheetAction>
              <SheetAction icon={FolderMinus} danger onClick={() => setTool('remove')}>{t('移除项目')}</SheetAction>
            </>}
            {actions.map(({ icon, label, onClick, disabled }) => (
              <SheetAction key={label} icon={icon} disabled={disabled} onClick={() => { setTool(null); onClick() }}>{label}</SheetAction>
            ))}
          </div>
          {sortable && <p className="qn-hint mt-2">{t('长按项目行可拖动排序（仅此手机）')}</p>}
        </Dialog>
      )}
      {(tool === 'hide' || tool === 'remove' || tool === 'trust') && desktopId &&
        <ConfirmProjectChange desktopId={desktopId} project={project} action={tool} onClose={() => setTool(null)} />}
      {tool === 'files' && <ProjectFileBrowser key={`${desktopId}:${project.id}`} desktopId={desktopId} project={project} onClose={() => setTool(null)} />}
      {tool === 'archive' && desktopId && <ArchivedConversations key={`${desktopId}:${project.id}`} desktopId={desktopId} project={project} onClose={() => setTool(null)} />}
    </>
  )
}

export function ConfirmProjectChange({ desktopId, project, action, onClose }: {
  desktopId: string; project: Project; action: MobileProjectAction; onClose: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const online = useApp(gatewayAvailable)
  const { id, targetId, path } = project
  const host = useDisplayTargets().find((item) => item.id === targetId)?.name
  const remove = action === 'remove'
  const trust = action === 'trust'

  async function confirm() {
    const app = useApp.getState()
    const conn = app.connections.find((item) => item.id === desktopId)
    if (busy || !conn || app.activeId !== desktopId || !gatewayAvailable(app)) return
    setBusy(true)
    setError('')
    try {
      await getGateway().rpc(conn, 'mobile.projects.manage', { targetId, id, path, action })
      updateWorkspaceProjects(conn, trust ? [{ ...project, trusted: true }] : [], project)
      const current = useApp.getState()
      if (current.activeId !== desktopId || !current.connections.includes(conn)) return
      useApp.setState({ projects: current.projects.flatMap((item) => item.targetId !== targetId || item.id !== id || item.path !== path
        ? [item] : trust ? [{ ...item, trusted: true }] : []) })
      toast(trust ? t('已信任项目') : remove ? t('已移除项目') : t('已隐藏项目'), { tone: 'ok' })
      onClose()
    } catch (err) {
      setBusy(false)
      setError(['forbidden', 'unknown_method', 'method_not_found'].includes(errorCode(err))
        ? t('当前电脑版本不支持此操作，请更新电脑端。') : friendlyError(err, t('项目操作失败')))
    }
  }

  return (
    <Dialog title={trust ? t('信任此项目？') : remove ? t('移除项目') : t('隐藏项目')} onClose={() => { if (!busy) onClose() }}>
      <p className="wrap-anywhere font-medium">{project.name}</p>
      <p className="qn-mono mt-1 mb-3 break-all text-xs text-qn-muted">{host ?? targetId} · {path}</p>
      <p className="mb-4 text-sm">{trust
        ? t('只信任你了解来源的项目。信任后，可在支持的对话中选择访问模式。') : remove
        ? t('将从电脑和手机的项目列表中移除，撤销项目信任，并可能暂停相关定时任务。磁盘文件和对话记录会保留。')
        : t('电脑和手机的项目及对话列表将隐藏此项目，保留项目信任。重新添加同一目录即可恢复显示。')}</p>
      {error && <Note tone="error" message={error} />}
      <div className="flex gap-2">
        <Button className="flex-1" disabled={busy} onClick={onClose}>{t('取消')}</Button>
        <Button className="flex-1" variant={remove ? 'danger' : 'primary'} disabled={busy || !online} onClick={() => void confirm()}>
          {busy ? t('正在处理') : trust ? t('信任') : remove ? t('确认移除') : t('确认隐藏')}
        </Button>
      </div>
    </Dialog>
  )
}

function ArchivedConversations({ desktopId, project, onClose }: { desktopId: string; project: Project; onClose: () => void }) {
  const list = useApp((s) => s.listArchivedConversations)
  const restore = useApp((s) => s.restoreConversation)
  const requestConnect = useApp((s) => s.requestConnect)
  const ready = useApp((s) => project.targetId === 'local' || s.targetStates[project.targetId]?.state === 'ready')
  const prefs = useWorkspacePreferences()
  const [result, setResult] = useState<Awaited<ReturnType<typeof list>> | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [restoring, setRestoring] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [visibleCount, setVisibleCount] = useState(THREAD_LIST_PAGE_SIZE)
  const [restored, setRestored] = useState<Set<string>>(() => new Set())
  const { targetId, path } = project
  useEffect(() => {
    if (!ready) return
    const controller = new AbortController()
    setResult(null)
    setLoading(true)
    setVisibleCount(THREAD_LIST_PAGE_SIZE)
    void list({ targetId, path }, {
      signal: controller.signal,
      onFirstPage: (page) => setResult((previous) => ({
        threads: mergeThreadSummaries([previous?.threads ?? [], page]), error: null,
      })),
    }).then((value) => {
      if (!controller.signal.aborted) setResult(value)
    }, (error) => {
      if (!controller.signal.aborted) setResult({ threads: [], error: friendlyError(error, t('读取归档失败')) })
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [list, targetId, path, attempt, ready])

  const threads = useMemo(() => {
    const rows = result?.threads ?? []
    return restored.size ? rows.filter((thread) => !restored.has(threadPreferenceKey(targetId, thread.agent, thread.id))) : rows
  }, [result, restored, targetId])

  async function restoreThread(thread: NonNullable<typeof result>['threads'][number], key: string) {
    if (restoring) return
    setRestoring(key)
    setError(null)
    try {
      await restore(project.targetId, thread)
      setRestored((previous) => new Set(previous).add(key))
      if (useApp.getState().activeId === desktopId) void useWorkspace.getState().loadProjects(desktopId)
    } catch (error) {
      setError(friendlyError(error, t('恢复对话失败')))
    } finally {
      setRestoring(null)
    }
  }

  return (
    <Dialog title={t('已归档对话 · {name}', { name: project.name })} onClose={onClose}>
      {!ready ? <Note message={t('请先连接项目主机。')} actionLabel={t('连接主机')} onAction={() => requestConnect(project.targetId)} />
        : !result ? <Loading text={t('正在读取归档…')} /> : <>
          {result.error && <Note tone="error" message={result.error} actionLabel={t('重试')} onAction={() => setAttempt(attempt + 1)} />}
          {error && <Note tone="error" message={error} />}
          {!loading && !result.error && !threads.length && <Empty>{t('此项目没有已归档对话。')}</Empty>}
          {threads.slice(0, visibleCount).map((thread) => {
            const key = threadPreferenceKey(project.targetId, thread.agent, thread.id)
            const title = prefs?.threads[key]?.title ?? thread.title
            return <div key={key} className="qn-row gap-2 border-b border-qn-divider py-2">
              <div className="min-w-0 flex-1"><p className="truncate" title={title}>{title}</p><AgentTag agent={thread.agent} /></div>
              <Button aria-label={t('恢复 {title}', { title })} disabled={restoring !== null} onClick={() => void restoreThread(thread, key)}>
                {restoring === key ? t('恢复中…') : t('恢复')}
              </Button>
            </div>
          })}
          {threads.length > visibleCount && <Button onClick={() => setVisibleCount((count) => count + THREAD_LIST_PAGE_SIZE)}>
            {t('显示更多（{count} 条）', { count: threads.length - visibleCount })}
          </Button>}
          {loading && <Loading text={t('正在读取归档…')} />}
        </>}
    </Dialog>
  )
}

/** 目录在前，组内按名称自然排序；电脑端返回的顺序不保证。 */
function sortEntries(entries: readonly ProjectFile[], locale: string): ProjectFile[] {
  return [...entries].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'dir' ? -1 : 1)
    || a.name.localeCompare(b.name, locale, { numeric: true, sensitivity: 'base' }))
}

const LARGE_FILE_BYTES = 100 * 1024 * 1024

type FileState = 'running' | 'starting' | 'done' | 'idle'

function DownloadProgress({ job }: { job: DeviceDownload }) {
  return (
    <span className="mt-1.5 flex items-center gap-2">
      <progress className="qn-meter min-w-0 flex-1" value={job.written} max={job.size || 1} aria-label={t('下载进度')} />
      <span className="text-xs whitespace-nowrap text-qn-muted tabular-nums">{formatBytes(job.written)} / {formatBytes(job.size)}</span>
    </span>
  )
}

function ProjectFileBrowser({ project, desktopId, onClose }: {
  project: Project; desktopId: string | null; onClose: () => void
}) {
  const [path, setPath] = useState('')
  const [query, setQuery] = useState('')
  const [hidden, setHidden] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [listing, setListing] = useState<ProjectFiles | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [needsTarget, setNeedsTarget] = useState(false)
  const [selected, setSelected] = useState<ProjectFile | null>(null)
  const [confirming, setConfirming] = useState<ProjectFile | null>(null)
  const [job, setJob] = useState<DeviceDownload | null>(null)
  const [starting, setStarting] = useState<string | null>(null)
  const targetState = useApp((s) => s.targetStates[project.targetId]?.state)
  const requestConnect = useApp((s) => s.requestConnect)
  const openFile = useApp((s) => s.openFile)
  const fileAvailable = Boolean(getWindowNativePort())
  const locale = getLocale() === 'en' ? 'en-US' : 'zh-CN'

  const search = query.trim()
  const { id: projectId, targetId } = project
  useEffect(() => {
    const request = new AbortController()
    setListing(null)
    setMessage(null)
    setNeedsTarget(false)
    const timer = setTimeout(() => {
      void projectRpc<ProjectFiles>({ id: projectId, targetId }, search ? 'mobile.files.search' : 'mobile.files.list',
        { path, hidden, ...(search ? { query: search } : {}) }, desktopId, request.signal).then((result) => {
        if (request.signal.aborted) return
        if (!result || !Array.isArray(result.entries)) {
          setMessage(t('电脑或目标服务版本不支持项目文件，请更新后重试'))
          return
        }
        setListing(result)
      }, (error: unknown) => {
        if (!request.signal.aborted) {
          const disconnected = error instanceof NativeRequestError && error.code === 'not_connected'
          setNeedsTarget(disconnected)
          setMessage(disconnected ? t('需要先连接此项目的目标。') : friendlyError(error, t('读取项目文件失败')))
        }
      })
    }, search ? 220 : 0)
    return () => { request.abort(); clearTimeout(timer) }
  }, [projectId, targetId, project.path, desktopId, path, search, hidden, refresh, targetState])

  const running = job?.state === 'running'
  const busy = running || starting !== null

  const jobId = job?.id
  useEffect(() => {
    if (!fileAvailable) return
    if (jobId) return subscribeDownload(jobId, setJob)
    let current = true
    void currentDownload().then((next) => {
      if (current && next) setJob(next)
    })
    return () => { current = false }
  }, [fileAvailable, jobId])

  function browse(next: string) {
    setPath(next)
    setQuery('')
    setSelected(null)
  }

  async function download(file: ProjectFile) {
    if (busy) return
    setStarting(file.path)
    try {
      const started = await startProjectDownload(desktopId, project, file)
      if (started) setJob(started)
    } catch (error) {
      toast(friendlyError(error, t('下载失败')), { tone: 'error' })
    } finally {
      setStarting(null)
    }
  }

  /** 行尾下载键：先弹确认框，确定后转入后台下载。 */
  function quickDownload(file: ProjectFile) {
    setConfirming(file)
  }

  function confirmDownload() {
    const file = confirming
    setConfirming(null)
    if (file) void download(file)
  }

  function cancelDownload() {
    if (job) void cancelProjectDownload(job.id)
  }

  function fileState(file: ProjectFile): FileState {
    if (job?.path === file.path && job.state === 'running') return 'running'
    if (starting === file.path) return 'starting'
    if (job?.path === file.path && job.state === 'done') return 'done'
    return 'idle'
  }

  const searching = search !== ''
  const entries = useMemo(() => listing ? (searching ? listing.entries : sortEntries(listing.entries, locale)) : [],
    [listing, searching, locale])
  const crumbs = folderCrumbs(path)
  // 正在下载的文件不在当前列表里（换了目录或在搜索）时，在顶部保留一条进度，随时可取消。
  const jobVisible = running && entries.some((entry) => entry.path === job.path)

  return (
    <Dialog title={t('项目文件 · {name}', { name: project.name })} placement="full" onClose={onClose}>
      <div className="space-y-2">
        <SearchField label={t('搜索项目文件')} placeholder={t('搜索文件名或相对路径')}
          query={query} onChange={(value) => { setQuery(value); setSelected(null) }} />
        <div className="flex min-w-0 items-center gap-1">
          <Button variant="ghost" className="qn-list-action shrink-0" aria-label={t('上级目录')} title={t('上级目录')}
            onClick={() => browse(parentFolder(path))} disabled={!path || searching}>
            <ArrowUp size={18} strokeWidth={1.75} aria-hidden />
          </Button>
          {/* 面包屑可横向滚动，深层目录也能一步跳回任意上级。 */}
          <nav className="flex min-w-0 flex-1 items-center overflow-x-auto text-sm whitespace-nowrap" aria-label={t('当前目录')}>
            <button type="button" className={`min-h-11 shrink-0 px-1 ${crumbs.length ? 'text-qn-muted' : 'font-medium'}`}
              onClick={() => browse('')} aria-current={crumbs.length ? undefined : 'page'}>{project.name}</button>
            {crumbs.map((crumb, index) => {
              const last = index === crumbs.length - 1
              return (
                <span key={crumb.path} className="flex shrink-0 items-center">
                  <ChevronRight size={14} className="text-qn-dim" aria-hidden />
                  <button type="button" className={`min-h-11 px-1 ${last ? 'font-medium' : 'text-qn-muted'}`}
                    onClick={() => browse(crumb.path)} aria-current={last ? 'page' : undefined}>{crumb.name}</button>
                </span>
              )
            })}
          </nav>
          <Button variant="ghost" className={`qn-list-action shrink-0 ${hidden ? 'text-qn-accent' : ''}`} aria-pressed={hidden}
            aria-label={t('显示隐藏文件')} title={t('显示隐藏文件')} onClick={() => setHidden(!hidden)}>
            {hidden ? <Eye size={18} strokeWidth={1.75} aria-hidden /> : <EyeOff size={18} strokeWidth={1.75} aria-hidden />}
          </Button>
          <Button variant="ghost" className="qn-list-action shrink-0" aria-label={t('刷新文件')} onClick={() => setRefresh(refresh + 1)}>
            <RotateCw size={17} strokeWidth={1.75} aria-hidden />
          </Button>
        </div>
        {!fileAvailable && !browserBuild && <p className="qn-hint">{t('请在 Android 应用中下载。')}</p>}
        {running && !jobVisible && (
          <div className="qn-surface px-3 py-2">
            <div className="flex items-center gap-2">
              <Download size={16} className="shrink-0 text-qn-accent" aria-hidden />
              <p className="min-w-0 flex-1 truncate text-sm" title={job.name}>{t('正在下载 {name}', { name: job.name })}</p>
              <Button variant="ghost" className="qn-list-action -my-1 shrink-0" aria-label={t('取消下载 {name}', { name: job.name })} onClick={cancelDownload}>
                <X size={18} aria-hidden />
              </Button>
            </div>
            <DownloadProgress job={job} />
          </div>
        )}
        {message && <Note message={message} tone="error" onClose={() => setMessage(null)}
          actionLabel={needsTarget ? t('连接目标') : undefined} onAction={needsTarget ? () => requestConnect(project.targetId) : undefined} />}
        {listing === null && !message && <p className="py-4 text-center text-sm text-qn-muted" role="status">{t('正在读取文件…')}</p>}
        {listing?.entries.length === 0 && <p className="py-4 text-center text-sm text-qn-muted">{searching ? t('没有匹配的文件') : t('目录为空')}</p>}
        {listing?.truncated && <p className="text-xs text-qn-warn">{t('结果较多，请缩小查询范围。')}</p>}
        {entries.length > 0 && (
          <ul className="qn-surface overflow-hidden">
            {entries.map((entry) => {
              const label = searching ? entry.path : entry.name
              if (entry.kind === 'dir') {
                return (
                  <li key={entry.path} className="border-b border-qn-divider last:border-0">
                    <button className="qn-row px-3 py-2" type="button" onClick={() => browse(entry.path)}>
                      <Folder size={18} strokeWidth={1.75} className="shrink-0 text-qn-accent" aria-hidden />
                      <span className="min-w-0 flex-1 truncate text-sm">{label}</span>
                      <ChevronRight size={16} className="shrink-0 text-qn-dim" aria-hidden />
                    </button>
                  </li>
                )
              }
              const state = fileState(entry)
              return (
                <li key={entry.path} className="flex items-center border-b border-qn-divider last:border-0">
                  <button className="qn-row min-w-0 flex-1 items-start py-2.5 pr-1 pl-3" type="button" onClick={() => {
                    if (entry.size <= PROJECT_PREVIEW_MAX_BYTES) {
                      void openFile({ path: joinPath(project.path, entry.path) }, { project })
                    } else setSelected(entry)
                  }}>
                    <FileText size={18} strokeWidth={1.75} className="mt-px shrink-0 text-qn-muted" aria-hidden />
                    <span className="min-w-0 flex-1">
                      {/* 同前缀的文件（如只差版本号的安装包）截断成一行无法区分，名称最多折两行。 */}
                      <span className="line-clamp-2 text-sm [overflow-wrap:anywhere]">{label}</span>
                      {state === 'running' && job ? <DownloadProgress job={job} /> : (
                        <span className="mt-0.5 block text-xs text-qn-muted">
                          {formatBytes(entry.size)}{entry.mtimeMs > 0 && ` · ${formatFileTime(entry.mtimeMs, locale)}`}
                          {state === 'done' && <span className="text-qn-ok"> · {t('已保存')}</span>}
                        </span>
                      )}
                    </span>
                  </button>
                  {(fileAvailable || browserBuild) && (state === 'running' ? (
                    <Button variant="ghost" className="qn-list-action mr-1 shrink-0" aria-label={t('取消下载 {name}', { name: entry.name })} onClick={cancelDownload}>
                      <X size={18} aria-hidden />
                    </Button>
                  ) : (
                    <Button variant="ghost" className="qn-list-action mr-1 shrink-0 text-qn-accent" aria-label={t('下载 {name}', { name: entry.name })}
                      // 另一个文件下载中也能点开确认框，框里说明需等它完成。
                      disabled={starting !== null} onClick={() => quickDownload(entry)}>
                      {state === 'starting' ? <LoadingIcon size={18} />
                        : state === 'done' ? <Check size={18} aria-hidden /> : <Download size={18} strokeWidth={1.75} aria-hidden />}
                    </Button>
                  ))}
                </li>
              )
            })}
          </ul>
        )}
      </div>
      {selected && (browserBuild ? (
        <BrowserDownloadDialog key={selected.path} desktopId={desktopId} project={project} file={selected}
          notice={t('文件超过 2 MiB，可下载后查看。')} onClose={() => setSelected(null)} />
      ) : (
        <FileDetails file={selected} locale={locale} job={job} state={fileState(selected)} fileAvailable={fileAvailable} busy={busy}
          onDownload={() => { setSelected(null); void download(selected) }} onCancel={cancelDownload} onClose={() => setSelected(null)} />
      ))}
      {confirming && (browserBuild ? (
        <BrowserDownloadDialog key={confirming.path} desktopId={desktopId} project={project} file={confirming} onClose={() => setConfirming(null)} />
      ) : (
        <DownloadConfirm file={confirming} otherJob={running && job.path !== confirming.path ? job.name : null}
          onConfirm={confirmDownload} onClose={() => setConfirming(null)} />
      ))}
    </Dialog>
  )
}

/** 下载确认：说明保存位置与后台进行，确定后立即关闭，不等下载结束。 */
export function DownloadConfirm({ file, otherJob, onConfirm, onClose }: {
  file: Pick<ProjectFile, 'name' | 'size'>
  otherJob?: string | null
  onConfirm: () => void
  onClose: () => void
}) {
  return (
    <Dialog title={t('下载文件')} onClose={onClose}>
      <p className="text-sm font-medium break-all">{file.name}</p>
      <p className="mt-1 text-xs text-qn-muted">{formatBytes(file.size)}</p>
      <p className="qn-hint mt-3">{t('在后台下载，可以继续操作或切到其他应用，完成后会提醒你。')}</p>
      {file.size >= LARGE_FILE_BYTES && <p className="mt-2 text-xs text-qn-warn">{t('文件超过 100 MiB，请确认网络与存储空间。')}</p>}
      {otherJob && <p className="mt-2 text-xs text-qn-warn">{t('正在下载 {name}，完成后可继续下载其他文件。', { name: otherJob })}</p>}
      <div className="mt-4 grid grid-cols-2 gap-2">
        <Button onClick={onClose}>{t('取消')}</Button>
        <Button variant="primary" disabled={Boolean(otherJob)} onClick={onConfirm}>{t('下载')}</Button>
      </div>
    </Dialog>
  )
}

/** 点文件行弹出的详情：完整名称与路径、大文件提醒，以及下载或取消。 */
function FileDetails({ file, locale, job, state, fileAvailable, busy, onDownload, onCancel, onClose }: {
  file: ProjectFile
  locale: string
  job: DeviceDownload | null
  state: FileState
  fileAvailable: boolean
  busy: boolean
  onDownload: () => void
  onCancel: () => void
  onClose: () => void
}) {
  const otherJob = job?.state === 'running' && job.path !== file.path ? job.name : null
  return (
    <Dialog title={t('文件详情')} onClose={onClose}>
      <p className="text-sm font-medium break-all">{file.name}</p>
      <p className="qn-mono mt-1 text-xs break-all text-qn-muted">{file.path}</p>
      <p className="mt-2 text-xs text-qn-muted">
        {formatBytes(file.size)}{file.mtimeMs > 0 && ` · ${new Date(file.mtimeMs).toLocaleString(locale)}`}
      </p>
      <div className="mt-3">
        <p className="qn-hint mb-2">{t('文件超过 2 MiB，可下载后查看。')}</p>
        {state === 'running' && job ? (
          <>
            <DownloadProgress job={job} />
            <p className="qn-hint mt-2">{t('关闭此页面或切到后台后下载会继续，进度见通知栏。')}</p>
            <Button className="mt-3 w-full" onClick={onCancel}>{t('取消下载')}</Button>
          </>
        ) : (
          <>
            {file.size >= LARGE_FILE_BYTES && <p className="mb-2 text-xs text-qn-warn">{t('文件超过 100 MiB，请确认网络与存储空间。')}</p>}
            {otherJob && <p className="qn-hint mb-2">{t('正在下载 {name}，完成后可继续下载其他文件。', { name: otherJob })}</p>}
            {state === 'done' && <p className="mb-2 text-xs text-qn-ok">{t('已保存到手机。')}</p>}
            {fileAvailable ? (
              <Button variant="primary" className="w-full" disabled={busy} onClick={onDownload}>
                {state === 'starting' ? <LoadingIcon size={18} /> : <Download size={18} strokeWidth={1.75} aria-hidden />}
                {state === 'done' ? t('重新下载') : t('下载')}
              </Button>
            ) : <p className="qn-hint">{t('请在 Android 应用中下载。')}</p>}
          </>
        )}
      </div>
    </Dialog>
  )
}
