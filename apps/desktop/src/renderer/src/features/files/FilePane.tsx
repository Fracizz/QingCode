import { useMemo, useRef, type RefObject } from 'react'
import type { EditorView } from '@codemirror/view'
import { openSearchPanel } from '@codemirror/search'
import {
  Code,
  Copy,
  Eye,
  Download,
  ExternalLink,
  FileText,
  Globe,
  Link2,
  ListTree,
  LocateFixed,
  LockKeyhole,
  MessageSquarePlus,
  PanelRightClose,
  RotateCw,
  Save,
  Search,
  Table2,
  X,
} from 'lucide-react'
import { isMermaidPath } from '@qn/codex-client/browser/mermaidPreview'
import { MermaidBlock } from '../../components/MermaidBlock'
import { copyImageSource, saveImageUrl } from '../../components/ImageMenu'
import { pdfFrameRef } from '@qn/codex-client/browser/pdfPreview'
import { isHtmlPath, MAX_HTML_PREVIEW_BYTES, isPdfPath, sandboxRelativePath, SANDBOX_IMAGE_ROOT, projectPathKey, t } from '@qn/codex-client'
import { prepareHtmlPreview } from '@qn/codex-client/browser/htmlPreview'
import type { FileDownloadProgress } from '../../../../shared/backendApi'
import { ErrorNote, IconButton, Spinner } from '../../components/ui'
import { cn } from '../../lib/cn'
import { PANEL_HEADER_CLASS } from '../../lib/layout'
import { copyText } from '../../lib/clipboard'
import { composerDraftKey, useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { addProjectFileReference, addProjectMention, prepareProjectDiffAnnotation } from '../composer/projectMention'
import { isSamePath, isWithinPath, relativePath, toWorkspaceRoot } from '../explorer/treeModel'
import { revealInExplorer } from '../explorer/revealInExplorer'
import { downloadProjectFile } from '../workspace/download'
import { openDiff, openFile } from '../workspace/openers'
import { TurnReview } from '../turnDelivery/TurnReview'
import { useGit } from '../git/gitStore'
import { joinRepoPath, repoKey } from '../git/gitModel'
import { CodeEditor } from './editor/CodeEditor'
import { CsvPreview } from './CsvPreview'
import type { BeginAnnotation } from './DiffAnnotator'
import { DiffView } from './DiffView'
import { BinaryNotice, ImageView } from './ImageView'
import { basename, csvDelimiter, dirname, fileKind, imageDataUrl, jsonFormat } from './fileLinks'
import { JsonPreview } from './JsonPreview'
import { MarkdownPreview } from './MarkdownPreview'
import { useFiles } from './filesStore'
import { canOpenInBrowser, canPreviewHtml, fitsHtmlRunLimit, openInBrowser, runInWebPreview } from './htmlRun'
import { readOnlyLabel, readOnlyReason } from './editModel'
import type { Tab } from './filesModel'
import { FileDialogs } from './dialogs'
import { FileTabs } from './FileTabs'
import { isOnThisComputer } from '../../lib/webWorkbench'

type ProjectScope = { targetId: string; cwd: string }

function canPreviewMermaid(tab: Tab): boolean {
  return tab.kind === 'file' && isMermaidPath(tab.path) && tab.status === 'ready' && !tab.binary && !tab.truncated
}

/** 读取失败且没有内容时仍走源码视图，避免把错误显示成空表格。 */
function hasText(tab: Tab): boolean {
  return tab.kind === 'file' && !tab.binary && (tab.status === 'ready' || tab.content !== '')
}

function canPreviewCsv(tab: Tab): boolean {
  return hasText(tab) && csvDelimiter(tab.path) !== null
}

function canPreviewJson(tab: Tab): boolean {
  return hasText(tab) && jsonFormat(tab.path) !== null
}

/** 从改动标记打开与 HEAD 的差异。标签已打开时重新读取，显示最近保存的内容。 */
function showChanges(tab: Tab, project?: ProjectScope): void {
  // 项目目录就是仓库时沿用它，差异页才能添加批注；否则按文件所在目录查找仓库。
  const status = project && useGit.getState().repos[repoKey(project.targetId, project.cwd)]?.status
  // 状态里列出的是文件的上级目录，说明它属于子模块或嵌套仓库，外层仓库读不到它的旧版本。
  const path = toWorkspaceRoot(tab.path)
  const nested = status?.files.some((file) => {
    const changed = joinRepoPath(status.root, file.path)
    return isWithinPath(path, changed) && !isSamePath(path, changed)
  })
  openDiff({ targetId: tab.targetId, path: tab.path, cwd: status && !nested ? project.cwd : dirname(tab.path), mode: 'worktree' })
  const { activeId, refresh } = useFiles.getState()
  if (activeId) refresh(activeId)
}

function HtmlPreview({ content, title, onOpenInBrowser, onRun }: {
  content: string
  title: string
  onOpenInBrowser?: () => void
  onRun?: () => void
}) {
  const { document: srcDoc, scriptsRemoved } = useMemo(() => prepareHtmlPreview(content), [content])
  return <>
    {/* 原型页常靠脚本渲染，停用后页面可能是空的，说明原因并给出运行入口：本机文件用默认浏览器，其他目标用网页预览。 */}
    {scriptsRemoved && (
      <div role="note" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-qn-border px-3 py-1.5 text-ui-sm text-qn-muted">
        <span className="min-w-0 flex-1">{t('页面脚本已停用，交互和脚本生成的内容不会显示')}</span>
        {onOpenInBrowser ? (
          <button type="button" className="qn-button-subtle qn-button-sm inline-flex items-center gap-1.5" onClick={onOpenInBrowser}>
            <ExternalLink size={14} aria-hidden />
            {t('在默认浏览器中打开')}
          </button>
        ) : onRun && (
          <button type="button" className="qn-button-subtle qn-button-sm inline-flex items-center gap-1.5" onClick={onRun}>
            <Globe size={14} aria-hidden />
            {t('在网页预览中运行')}
          </button>
        )}
      </div>
    )}
    <iframe title={title} sandbox="" srcDoc={srcDoc} className="block min-h-0 w-full flex-1 border-0" />
  </>
}

function TabBody({
  tab,
  editorRef,
  project,
  onRefresh,
  onLoadMore,
  onOpenFile,
}: {
  tab: Tab
  editorRef: RefObject<EditorView | null>
  project?: ProjectScope
  onRefresh: () => void
  onLoadMore: () => void
  onOpenFile: () => void
}) {
  const pdfRef = useMemo(() => pdfFrameRef(tab.path, tab.content, tab.encoding, tab.truncated),
    [tab.path, tab.content, tab.encoding, tab.truncated])
  const edit = useFiles((state) => state.edit)
  const save = useFiles((state) => state.save)
  const annotationScopeKey = useCodex((state) => tab.kind === 'diff' ? composerDraftKey(state) : undefined)

  if (tab.kind === 'diff') {
    const scope = project && tab.cwd && projectPathKey(tab.cwd) === projectPathKey(project.cwd) ? project : undefined
    const beginAnnotation: BeginAnnotation | undefined = scope && ((quote) => {
      const chat = useCodex.getState()
      if (chat.currentTargetId !== scope.targetId || !chat.currentCwd ||
        projectPathKey(chat.currentCwd) !== projectPathKey(scope.cwd) || chat.openingThread) return null
      const key = composerDraftKey(chat)
      const submit = prepareProjectDiffAnnotation(scope.targetId, scope.cwd, key, quote)
      return submit && ((comment) => {
        const current = useCodex.getState()
        return !current.openingThread && composerDraftKey(current) === key && submit(comment)
      })
    })
    const referencePathOf = (path: string) => scope && relativePath(scope.cwd, toWorkspaceRoot(path)).replaceAll('\\', '/')
    if (tab.review) {
      return <TurnReview key={tab.id} targetId={tab.targetId} cwd={tab.path} files={tab.review.files} revision={tab.revision}
        focusPath={tab.review.focusPath} focusRequest={tab.locationRequestId} annotationScopeKey={annotationScopeKey}
        beginAnnotation={beginAnnotation}
        referencePathOf={(path) => scope && isWithinPath(toWorkspaceRoot(path), scope.cwd) ? referencePathOf(path) : undefined} />
    }
    return (
      <DiffView
        diff={tab.diff}
        status={tab.status}
        path={tab.path}
        targetId={tab.targetId}
        cwd={tab.cwd ?? dirname(tab.path)}
        mode={tab.mode}
        commit={tab.commit}
        error={tab.error}
        errorCode={tab.errorCode}
        notice={tab.notice}
        truncated={tab.diffTruncated}
        onRetry={onRefresh}
        onOpenFile={onOpenFile}
        referencePath={referencePathOf(tab.path)}
        annotationScopeKey={annotationScopeKey}
        beginAnnotation={beginAnnotation}
      />
    )
  }
  const kind = fileKind(tab.path)
  const path = toWorkspaceRoot(tab.path)
  const referencePath = tab.status === 'ready' ? (project ? relativePath(project.cwd, path).replaceAll('\\', '/') : path) : undefined
  const addReference = (reference: string): boolean => {
    if (project && addProjectFileReference(project.targetId, project.cwd, reference)) return true
    useTargets.setState({ notice: t('请先打开当前项目的对话') })
    return false
  }
  const onDownload = tab.status === 'ready'
    ? (openAfterDownload: boolean, onProgress: (progress: FileDownloadProgress) => void) =>
      downloadProjectFile(tab.targetId, sandboxRelativePath(tab.path) ? SANDBOX_IMAGE_ROOT : project?.cwd ?? dirname(tab.path), tab.path, openAfterDownload, onProgress)
    : undefined
  let body
  if (tab.status === 'loading' && !tab.content) {
    body = (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <Spinner label={t('读取文件…')} />
      </div>
    )
  } else if (tab.status === 'error' && !tab.content && !tab.dirty) {
    // 初次读取失败时没有可预览的内容，空图片也不能据此判定为二进制文件。
    body = null
  } else if (pdfRef) {
    body = <iframe title={tab.title} ref={pdfRef} className="min-h-0 w-full flex-1 border-0" />
  } else if (tab.binary || isPdfPath(tab.path)) {
    body = <BinaryNotice key={tab.id} path={tab.path} onDownload={onDownload} />
  } else if (kind === 'image') {
    // 打开或刷新图片时，从适应窗口重新开始。
    body = tab.truncated ? (
      <BinaryNotice key={tab.id} path={tab.path} message={t('图片过大，仅能读取前 10 MiB')} onDownload={onDownload} />
    ) : (
      <ImageView key={`${tab.id}:${tab.revision}`} content={tab.content} path={tab.path} onDownload={onDownload} />
    )
  } else if (tab.view === 'preview' && canPreviewMermaid(tab)) {
    body = <div className="qn-scroll min-h-0 flex-1 overflow-auto px-4">
      <MermaidBlock key={tab.id} code={tab.content} file />
    </div>
  } else if (tab.view === 'preview' && canPreviewHtml(tab)) {
    const run = window.qn?.browserPreview && fitsHtmlRunLimit(tab)
      ? () => runInWebPreview(tab, project?.cwd ?? null)
      : undefined
    body = <HtmlPreview key={tab.id} title={tab.title} content={tab.content} onRun={run}
      onOpenInBrowser={canOpenInBrowser(tab) ? () => void openInBrowser(tab) : undefined} />
  } else if (kind === 'markdown' && tab.view === 'preview') {
    body = <>
      <MarkdownPreview key={tab.id} content={tab.content} targetId={tab.targetId} cwd={tab.cwd ?? dirname(tab.path)}
        revision={tab.revision} line={tab.line} locationRequestId={tab.locationRequestId}
        referencePath={referencePath} onAddReference={addReference}
        onViewSource={() => useFiles.getState().setView(tab.id, 'source')} />
      {tab.truncated && <button type="button" className="qn-button-subtle" disabled={tab.busy} onClick={onLoadMore}>
        {tab.busy ? t('加载中…') : t('加载更多')}
      </button>}
    </>
  } else if (tab.view === 'preview' && canPreviewCsv(tab)) {
    body = <CsvPreview key={tab.id} content={tab.content} delimiter={csvDelimiter(tab.path) ?? ','}
      truncated={tab.truncated} loadedBytes={tab.loadedBytes} busy={tab.busy} onLoadMore={onLoadMore} />
  } else if (tab.view === 'preview' && canPreviewJson(tab)) {
    body = <JsonPreview key={tab.id} content={tab.content} format={jsonFormat(tab.path) ?? 'json'}
      truncated={tab.truncated} loadedBytes={tab.loadedBytes} busy={tab.busy} onLoadMore={onLoadMore}
      onViewSource={() => useFiles.getState().setView(tab.id, 'source')} />
  } else {
    body = (
      <CodeEditor
        viewRef={editorRef}
        tab={tab}
        onChange={(text) => edit(tab.id, text)}
        onSave={() => void save(tab.id)}
        onLoadMore={onLoadMore}
        onShowChanges={() => showChanges(tab, project)}
        referencePath={referencePath}
        onAddReference={addReference}
        onCopyReference={(reference) => {
          void copyText(reference).then((copied) => {
            useTargets.setState({ notice: copied ? t('已复制引用') : t('复制失败') })
          })
        }}
      />
    )
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {tab.status === 'error' && (
        <div className="shrink-0 p-2">
          <ErrorNote message={tab.error ?? t('读取文件失败')} onRetry={onRefresh} />
        </div>
      )}
      {tab.kind === 'file' && tab.status === 'ready' && tab.notice && (
        <div role="note" className="shrink-0 break-all px-3 py-1.5 text-ui-sm text-qn-muted">
          {tab.notice}
        </div>
      )}
      {tab.status === 'ready' && isHtmlPath(tab.path) && tab.size > MAX_HTML_PREVIEW_BYTES && (
        <div role="note" className="shrink-0 px-3 py-1.5 text-ui-sm text-qn-muted">
          {t('文件超过 10 MiB，无法预览 HTML，已显示源码')}
        </div>
      )}
      {tab.saveError && (
        <div className="shrink-0 p-2 pt-0">
          <ErrorNote message={tab.saveError} />
        </div>
      )}
      {body}
    </div>
  )
}

/** 文件查看/编辑面板：标签栏 + 工具条 + 内容区；由总管放进布局（open=false 时不占位）。 */
export function FilePane({ className, scope, primary = false }: {
  className?: string
  scope?: ProjectScope
  primary?: boolean
}) {
  const { tabs: allTabs, activeId, open, setOpen, setView, refresh, loadMore, requestCloseAll, save } =
    useFiles()
  const editorRef = useRef<EditorView>(null)
  if (!open && !primary) return null
  const inProject = (tab: Tab) => scope && tab.targetId === scope.targetId &&
    (tab.review ? isSamePath(tab.path, scope.cwd) : isWithinPath(toWorkspaceRoot(tab.path), scope.cwd))
  const tabs = primary ? allTabs.filter(inProject) : allTabs
  const active = tabs.find((tab) => tab.id === activeId) ?? tabs[0] ?? null
  const markdown = active?.kind === 'file' && fileKind(active.path) === 'markdown'
  const html = active !== null && canPreviewHtml(active)
  const mermaid = active !== null && canPreviewMermaid(active)
  const csv = active !== null && canPreviewCsv(active)
  const json = active !== null && canPreviewJson(active)
  const hasPreview = markdown || html || mermaid || csv || json
  const reason = active ? readOnlyReason(active) : null
  const textReady = active?.kind === 'file' && active.status === 'ready' && !active.binary &&
    !isPdfPath(active.path) && fileKind(active.path) !== 'image'
  // 已完整读取的图片直接用内存中的原始字节复制和保存，项目外的文件也可用。
  const image = active?.kind === 'file' && active.status === 'ready' && !active.binary && !active.truncated &&
    fileKind(active.path) === 'image' && active.content ? active : null
  const sourceVisible = textReady && !(hasPreview && active.view === 'preview')
  // 预览和源码都复制文件原文，包含未保存的编辑；未读完的大文件要说明只复制了一部分。
  const copyContent = (tab: Tab): void => {
    void copyText(tab.content).then((copied) => {
      useTargets.setState({
        notice: !copied ? t('复制失败') : tab.truncated ? t('文件未完整加载，仅复制了已加载的内容') : t('已复制全文'),
      })
    })
  }
  const copyPath = (path: string): void => {
    void copyText(path).then((copied) => {
      useTargets.setState({ notice: copied ? t('已复制路径') : t('复制失败') })
    })
  }

  return (
    <div className={cn('qn-file-pane flex h-full min-h-0 flex-col overflow-hidden bg-qn-bg', className)}>
      <div className={cn(PANEL_HEADER_CLASS, 'flex shrink-0 items-center gap-1 border-b border-qn-border px-1.5')}>
        <FileTabs tabs={tabs} activeId={active?.id} />
        <div className="flex shrink-0 items-center gap-0.5 border-l border-qn-border pl-1">
          {active && (
            <>
              {reason && (
                <span
                  className="inline-flex h-6 items-center gap-1 rounded-md px-1 text-ui-xs text-qn-muted"
                  data-qn-tip={t('只读 · {reason}', { reason: readOnlyLabel(reason) })}
                >
                  <LockKeyhole size={12} />
                </span>
              )}
              {scope && inProject(active) && active.kind === 'file' && active.status === 'ready' && (
                <IconButton label={t('添加到对话')} size="sm" onClick={() => {
                  const path = relativePath(scope.cwd, toWorkspaceRoot(active.path))
                  if (!addProjectMention(scope.targetId, scope.cwd, path)) {
                    useTargets.setState({ notice: t('请先打开当前项目的对话') })
                  }
                }}>
                  <MessageSquarePlus size={14} />
                </IconButton>
              )}
              {scope && inProject(active) && active.kind === 'file' && !isOnThisComputer(active.targetId) && !image && (
                <IconButton label={t('下载远程磁盘文件到本机')} size="sm"
                  onClick={() => void downloadProjectFile(active.targetId, scope.cwd, active.path)}>
                  <Download size={14} />
                </IconButton>
              )}
              {sourceVisible && (
                <IconButton
                  label={t('在文件中查找（Ctrl+F）')}
                  size="sm"
                  onClick={() => {
                    const view = editorRef.current
                    if (view) openSearchPanel(view)
                  }}
                >
                  <Search size={14} />
                </IconButton>
              )}
              {textReady && (
                <IconButton label={t('复制全文')} size="sm" disabled={!active.content} onClick={() => copyContent(active)}>
                  <Copy size={14} />
                </IconButton>
              )}
              {image && <>
                <IconButton label={t('复制图片')} size="sm"
                  onClick={() => void copyImageSource(imageDataUrl(image.content, image.path))}>
                  <Copy size={14} />
                </IconButton>
                <IconButton label={t('图片另存为…')} size="sm"
                  onClick={() => saveImageUrl(imageDataUrl(image.content, image.path), basename(image.path))}>
                  <Download size={14} />
                </IconButton>
              </>}
              {!active.review && <IconButton label={t('复制路径')} size="sm" onClick={() => copyPath(active.path)}>
                <Link2 size={14} />
              </IconButton>}
              {inProject(active) && active.kind === 'file' && (
                <IconButton label={t('在资源管理器中定位')} size="sm" onClick={() => revealInExplorer(active.targetId, active.path)}>
                  <LocateFixed size={14} />
                </IconButton>
              )}
              <IconButton label={t('刷新（有未保存改动时会先确认）')} size="sm" onClick={() => refresh(active.id)}>
                <RotateCw size={14} />
              </IconButton>
              {active.kind === 'file' && !reason && active.dirty && (
                <IconButton
                  label={t('保存（Ctrl+S）')}
                  size="sm"
                  disabled={active.saving}
                  onClick={() => void save(active.id)}
                >
                  <Save size={14} />
                </IconButton>
              )}
              {(markdown || mermaid || csv || json) && (
                <IconButton
                  label={active.view === 'preview' ? t('查看源码') : mermaid ? t('Mermaid 预览')
                    : csv ? t('表格视图') : json ? t('树形视图') : t('Markdown 预览')}
                  size="sm"
                  onClick={() => setView(active.id, active.view === 'preview' ? 'source' : 'preview')}
                >
                  {active.view === 'preview' ? <Code size={14} /> : csv ? <Table2 size={14} /> : json ? <ListTree size={14} /> : <Eye size={14} />}
                </IconButton>
              )}
              <IconButton label={t('关闭全部标签')} size="sm" onClick={() => requestCloseAll(tabs.map((tab) => tab.id))}>
                <X size={14} />
              </IconButton>
            </>
          )}
          {!primary && <IconButton label={t('收起文件查看面板')} size="sm" onClick={() => setOpen(false)}>
            <PanelRightClose size={14} />
          </IconButton>}
        </div>
      </div>

      {active && html && (
        <div className="flex shrink-0 border-b border-qn-border px-2 py-1">
          <div role="group" aria-label={t('HTML 视图')} className="qn-segment inline-grid auto-cols-fr grid-flow-col gap-1">
            <button type="button" aria-pressed={active.view === 'preview'}
              className="inline-flex min-h-6 items-center justify-center gap-1.5 whitespace-nowrap px-2 text-ui-sm"
              onClick={() => setView(active.id, 'preview')}>
              <Eye size={14} aria-hidden />
              {t('HTML 预览')}
            </button>
            <button type="button" aria-pressed={active.view === 'source'}
              className="inline-flex min-h-6 items-center justify-center gap-1.5 whitespace-nowrap px-2 text-ui-sm"
              onClick={() => setView(active.id, 'source')}>
              <Code size={14} aria-hidden />
              {t('查看源码')}
            </button>
          </div>
          <div className="ml-auto flex items-center gap-0.5">
            {canOpenInBrowser(active) && (
              <IconButton label={t('在默认浏览器中打开')} size="sm" onClick={() => void openInBrowser(active)}>
                <ExternalLink size={14} />
              </IconButton>
            )}
            {/* 内嵌预览停用脚本；网页预览在隔离页面里运行，内容取编辑器当前文本。 */}
            {window.qn?.browserPreview && fitsHtmlRunLimit(active) && (
              <IconButton label={t('在网页预览中运行')} size="sm"
                onClick={() => runInWebPreview(active, inProject(active) ? scope?.cwd ?? null : null)}>
                <Globe size={14} />
              </IconButton>
            )}
          </div>
        </div>
      )}

      {active ? (
        <TabBody
          editorRef={editorRef}
          tab={active}
          project={inProject(active) ? scope : undefined}
          onRefresh={() => refresh(active.id)}
          onLoadMore={() => loadMore(active.id)}
          onOpenFile={() => openFile({ targetId: active.targetId, path: active.path })}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <FileText size={26} className="text-qn-dim" />
          <div className="text-ui text-qn-muted">{primary ? t('选择文件开始查看') : t('点击对话里的文件路径或 Markdown 链接，在这里查看与编辑')}</div>
          <div className="text-ui-sm text-qn-dim">{t('Ctrl+S 保存、Ctrl+F 搜索、Ctrl+H 替换、Ctrl+G 跳转行')}</div>
        </div>
      )}
      <FileDialogs />
    </div>
  )
}
