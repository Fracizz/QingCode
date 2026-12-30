import { isMermaidPath } from '@qn/codex-client/browser/mermaidPreview'
import { MermaidBlock } from './MermaidBlock'
import { pdfFrameRef } from '@qn/codex-client/browser/pdfPreview'
import { fenceFrontMatter, isHtmlPath, isMarkdownPath, markCallouts, MAX_HTML_PREVIEW_BYTES, projectPathKey, t } from '@qn/codex-client'
import { prepareHtmlPreview, prepareMobileHtmlPreview } from '@qn/codex-client/browser/htmlPreview'
import { Code, Copy, Download, Eye, Link2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { browserBuild } from '../browserGateway'
import { copyWithFeedback } from '../clipboard'
import { startProjectDownload } from '../downloads'
import { basename, imageDataUrl, isImagePath } from '../fileLinks'
import { getWindowNativePort } from '../native'
import { projectConnection, projectFileLocation } from '../projectApi'
import { getGateway, serverRpc } from '../client'
import { friendlyError, parseProjects } from '../state'
import { useApp } from '../store'
import { toast } from '../toast'
import type { Project } from '../types'
import { diffRows, formatBytes, numberLines, parentDir, parseFsRead, PROJECT_PREVIEW_MAX_BYTES, viewKind, type DiffRow } from '../viewer'
import { BrowserDownloadDialog } from './BrowserDownloadDialog'
import { FileActionsContext, Markdown, type FileActions } from './MessageItem'
import { Badge, Button, Dialog, Header, Loading, LoadingIcon, Note } from './ui'
import { InteractiveHtml } from './InteractiveHtml'
import { ZoomableImage } from './ZoomableImage'

const DIFF_CLASS: Record<DiffRow['kind'], string> = {
  add: 'qn-diff-add',
  remove: 'qn-diff-remove',
  hunk: 'qn-diff-hunk',
  meta: 'qn-diff-meta',
  context: '',
}

function HtmlPreview({ content, title, desktopId, targetId, path }: {
  content: string; title: string; desktopId: string | null; targetId: string; path: string
}) {
  const source = useMemo(() => ({ desktopId, targetId, path, content }), [desktopId, targetId, path, content])
  const [loaded, setLoaded] = useState<{
    source: typeof source; preview: Awaited<ReturnType<typeof prepareMobileHtmlPreview>>; loading?: boolean
  } | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const staticPreview = (incomplete: boolean) => ({
      document: prepareHtmlPreview(source.content).document, interactive: false, incomplete, externalScript: false,
    })
    // 弱网下先展示可读的正文。快速加载时只解析一次，避免 iframe 闪烁。
    const timer = setTimeout(() => {
      setLoaded({ source, preview: staticPreview(false), loading: true })
    }, 800)
    prepareMobileHtmlPreview(source.content, source.path, async (path, kind) => {
      const connection = projectConnection(source.desktopId)
      if (!connection) return null
      const params = kind === 'image'
        ? { path, encoding: 'base64' as const, length: 5 * 1024 * 1024 }
        : { path, encoding: 'utf8' as const, length: 512 * 1024, htmlPath: source.path }
      const file = parseFsRead(await serverRpc(connection, {
        targetId: source.targetId, method: 'fs.read', params,
      }), path)
      if (!file || file.truncated || file.offset !== 0 || file.encoding !== params.encoding || file.size > params.length) return null
      if (kind === 'style') return file.binary ? null : file.content
      return /^[a-z0-9+/]+={0,2}$/i.test(file.content) ? file.content : null
    }, signal).then((preview) => {
      if (!signal.aborted) setLoaded({ source, preview })
    }).catch(() => {
      if (!signal.aborted) setLoaded({ source, preview: staticPreview(true) })
    }).finally(() => clearTimeout(timer))
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [source])
  if (loaded?.source !== source) return <Loading />
  const { document: html, interactive, incomplete, externalScript } = loaded.preview
  const notice = [
    incomplete && t('部分本地图片或样式未能加载'),
    externalScript && t('仅支持内嵌脚本，外部脚本未加载'),
  ].filter(Boolean).join(' ')
  return <>
    {loaded.loading && <Loading text={t('正在加载本地图片和样式…')} />}
    {notice && <Note message={notice} tone="warn" />}
    {interactive
      ? <InteractiveHtml title={title} html={html} notice={notice} />
      : <iframe title={title} sandbox="" srcDoc={html} className="block min-h-0 w-full flex-1 border-0" />}
  </>
}

const BLOCK_LINES = 72
type CodeRow = { text: string; no?: number; kind?: DiffRow['kind']; oldNo?: number; newNo?: number }

/** 未进入视口的块只保留一个原文节点，跨块选择和浏览器查找仍能覆盖完整文本。 */
function CodeBlock({ rows, start, line }: { rows: CodeRow[]; start: number; line: number | null }) {
  const block = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(start === 0 || typeof IntersectionObserver === 'undefined')
  const target = line !== null && line > start && line <= start + rows.length
  useEffect(() => {
    const element = block.current
    if (!element || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry) return
      // 用户拖动选区期间保留端点所在的 DOM 节点。
      const selection = window.getSelection()
      if (selection && !selection.isCollapsed && (element.contains(selection.anchorNode) || element.contains(selection.focusNode))) return
      setNear(entry.isIntersecting)
    }, { rootMargin: '800px' })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return <div ref={block} data-start={start}>
    {near || target ? rows.map((row, index) => (
      <div key={index} data-line={row.no} data-index={start + index}
        className={`qn-code-row ${row.kind ? DIFF_CLASS[row.kind] : row.no === line ? 'qn-code-row-hit' : ''}`}>
        <span className="qn-code-no">{row.no ?? (row.kind === 'add' ? row.newNo : row.oldNo)}</span>
        <span className="qn-code-text">{row.text || ' '}</span>
      </div>
    )) : <div className="qn-code-plain" style={{ height: rows.length + 'lh' }}>{rows.map(({ text }) => text || ' ').join('\n')}</div>}
  </div>
}

function CodeRows({ rows, line = null }: { rows: CodeRow[]; line?: number | null }) {
  const blocks = useMemo(() => Array.from({ length: Math.ceil(rows.length / BLOCK_LINES) },
    (_, i) => rows.slice(i * BLOCK_LINES, (i + 1) * BLOCK_LINES)), [rows])
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (line) ref.current?.querySelector(`[data-line="${line}"]`)?.scrollIntoView({ block: 'center' })
  }, [line, rows.length])
  return <div ref={ref} className="qn-code qn-scroll" onCopy={(event) => {
    const selection = window.getSelection()
    if (!selection?.rangeCount || selection.isCollapsed) return
    const range = selection.getRangeAt(0)
    if (!event.currentTarget.contains(range.commonAncestorContainer)) return
    // 行号只作视觉标记。按选区两端从原始行重建，避免 flex 行和普通文本块混排产生多余换行。
    const locate = (node: Node, offset: number) => {
      const element = node.parentElement
      if (node.nodeType !== Node.TEXT_NODE || !element) return
      const row = element.closest<HTMLElement>('[data-index]')
      if (row) return { index: Number(row.dataset.index), offset: element.matches('.qn-code-no') ? 0 : offset }
      const block = element.closest<HTMLElement>('[data-start]')
      if (!block) return
      const prefix = node.textContent!.slice(0, offset).split('\n')
      return { index: Number(block.dataset.start) + prefix.length - 1, offset: prefix.at(-1)!.length }
    }
    const a = locate(range.startContainer, range.startOffset)
    const b = locate(range.endContainer, range.endOffset)
    if (!a || !b) return
    const lines = rows.slice(a.index, b.index + 1).map((row) => row.text)
    lines[lines.length - 1] = lines.at(-1)!.slice(0, b.offset)
    lines[0] = lines[0]!.slice(a.offset)
    event.clipboardData.setData('text/plain', lines.join('\n'))
    event.preventDefault()
  }}>
    {blocks.map((block, i) => <CodeBlock key={i} rows={block} start={i * BLOCK_LINES} line={line} />)}
  </div>
}

function TextView({ content, line }: { content: string; line: number | null }) {
  const rows = useMemo(() => numberLines(content), [content])
  if (!rows.length) return <div className="py-6 text-center text-sm text-qn-muted">{t('（空文件）')}</div>
  return <CodeRows rows={rows} line={line} />
}

export function DiffView({ text }: { text: string }) {
  const { rows, truncated } = useMemo(() => diffRows(text), [text])
  if (!rows.length) return <div className="py-6 text-center text-sm text-qn-muted">{t('没有差异')}</div>
  return <>
    {truncated && <Note message={t('差异较长，仅显示前 {count} 行', { count: rows.length })} tone="warn" />}
    <CodeRows rows={rows} />
  </>
}

function FileDownloadButton({ desktopId, project, path, name, size }: {
  desktopId: string; project: Project; path: string; name: string; size: number
}) {
  const [starting, setStarting] = useState(false)
  const [browserOpen, setBrowserOpen] = useState(false)

  async function download() {
    if (browserBuild) {
      setBrowserOpen(true)
      return
    }
    setStarting(true)
    try {
      await startProjectDownload(desktopId, project, { path, name, size })
    } catch (error) {
      toast(friendlyError(error, t('下载失败')), { tone: 'error' })
    } finally {
      setStarting(false)
    }
  }

  return (
    <>
      <Button variant="ghost" className="shrink-0 px-3 text-xs" onClick={() => void download()} disabled={starting}>
        {starting ? <LoadingIcon size={16} /> : <Download size={16} strokeWidth={1.75} aria-hidden />}
        {t('下载')}
      </Button>
      {browserOpen && <BrowserDownloadDialog desktopId={desktopId} project={project} file={{ path, name, size }} onClose={() => setBrowserOpen(false)} />}
    </>
  )
}

/** 可下载文件所属的项目。终端能从工作台直接打开，此时页面没有加载该目标的项目列表，需要单独查询。 */
function useDownloadLocation(desktopId: string | null, targetId: string | undefined, path: string | undefined, project?: Project) {
  const projects = useApp((s) => s.projects)
  const [fetched, setFetched] = useState<{ desktopId: string; targetId: string; projects: Project[] } | null>(null)
  const known = targetId && path
    ? (project && projectFileLocation([project], targetId, path)) ?? projectFileLocation(projects, targetId, path)
    : null
  const missing = Boolean(desktopId && targetId && path && !known)

  useEffect(() => {
    const connection = missing ? projectConnection(desktopId) : null
    if (!connection || !desktopId || !targetId) return
    let active = true
    // 查询失败时只是不显示下载入口，不影响查看文件。
    getGateway().rpc<unknown>(connection, 'projects.list', { targetId }).then((result) => {
      if (active) setFetched({ desktopId, targetId, projects: parseProjects(result) })
    }).catch(() => undefined)
    return () => { active = false }
  }, [missing, desktopId, targetId, path])

  if (known || !targetId || !path) return known
  return fetched?.desktopId === desktopId && fetched?.targetId === targetId
    ? projectFileLocation(fetched.projects, targetId, path) : null
}

/** 全屏只读查看页，可下载项目内的原文件。 */
export function FileViewer() {
  const viewer = useApp((s) => s.viewer)
  const desktopId = useApp((s) => s.activeId)
  const close = useApp((s) => s.closeViewer)
  const loadMore = useApp((s) => s.loadMoreFile)
  const openFile = useApp((s) => s.openFile)
  const openDiff = useApp((s) => s.openDiff)
  const setView = useApp((s) => s.setViewerView)
  const terminal = viewer?.terminal
  const project = viewer?.project
  const modal = Boolean(terminal || project)
  const markdownRef = useRef<HTMLDivElement>(null)
  const viewKey = viewer ? `${viewer.path}:${viewer.line ?? ''}` : ''
  const markdownActions = useMemo<FileActions | null>(() => viewer?.mode === 'file' ? {
    cwd: parentDir(viewer.path),
    loadImage: async (path) => {
      // 仅自动加载文档目录下的图片，跨目录链接仍需手动打开。网关继续校验项目边界和符号链接。
      const directory = projectPathKey(parentDir(viewer.path))
      const connection = projectConnection(desktopId)
      if (!connection || !directory || !projectPathKey(path).startsWith(directory.replace(/\/$/, '') + '/')) return null
      const image = parseFsRead(await serverRpc(connection, {
        targetId: viewer.targetId, method: 'fs.read', params: { path, encoding: 'base64' },
      }), path)
      return image && !image.truncated && viewKind(image) === 'image' ? imageDataUrl(image.content, path) : null
    },
    openFile: (location) => void openFile(location, project ? { project } : terminal),
    openDiff: (path, diff) => void openDiff({ path, diff: diff ?? null }, terminal),
  } : null, [desktopId, viewer?.mode, viewer?.path, viewer?.targetId, openFile, openDiff, terminal, project])

  const file = viewer?.file
  const overLimit = Boolean(project && file && file.size > PROJECT_PREVIEW_MAX_BYTES)
  const pdfRef = useMemo(() => !overLimit && file && pdfFrameRef(file.path, file.content, file.encoding, file.truncated), [file, overLimit])
  const downloadable = Boolean(file && viewer?.mode === 'file' && (browserBuild || getWindowNativePort()))
  const download = useDownloadLocation(desktopId, viewer?.targetId, downloadable ? viewer?.path : undefined, project)
  if (!viewer) return null
  const kind = pdfRef ? 'pdf' : file && !overLimit ? viewKind(file) : null
  const title = basename(viewer.path) || viewer.path
  const imageRequested = viewer.mode === 'file' && isImagePath(viewer.path)
  const markdown = viewer.mode === 'file' && kind === 'text' && isMarkdownPath(viewer.path)
  const mermaid = viewer.mode === 'file' && kind === 'text' && isMermaidPath(viewer.path) && !!file && !file.truncated
  const html = viewer.mode === 'file' && kind === 'text' && isHtmlPath(viewer.path) &&
    !!file && !file.truncated && file.size <= MAX_HTML_PREVIEW_BYTES
  const preview = (markdown || html || mermaid) && (viewer.view ? viewer.view === 'preview' : markdown || !viewer.line)
  const htmlPreview = preview && html

  const label = t('查看 {name}', { name: title })
  const content = (
    <div className="qn-viewer" data-image={imageRequested || undefined}
      role={modal ? undefined : 'dialog'} aria-modal={modal ? undefined : true} aria-label={modal ? undefined : label}>
      <Header
        title={viewer.mode === 'diff' ? t('差异 · {name}', { name: title }) : title}
        subtitle={viewer.path}
        onBack={close}
        right={(
          <>
            <Button variant="ghost" className="qn-header-icon size-11 shrink-0" aria-label={t('复制路径')}
              title={t('复制路径')} onClick={() => void copyWithFeedback(viewer.path, { success: t('已复制路径') })}>
              <Link2 size={19} aria-hidden />
            </Button>
            {(markdown || html || mermaid) && (
              <Button variant="ghost" className="qn-header-icon" aria-pressed={!preview}
                aria-label={preview ? t('查看源码') : html ? t('HTML 预览') : mermaid ? t('Mermaid 预览') : t('Markdown 预览')}
                onClick={() => setView(preview ? 'source' : 'preview')}>
                {preview ? <Code size={19} aria-hidden /> : <Eye size={19} aria-hidden />}
              </Button>
            )}
            <Badge>{t('只读')}</Badge>
          </>
        )}
      />
      <div className={`qn-body qn-scroll${kind === 'image' || htmlPreview || pdfRef ? ' flex flex-col' : ''}`}>
        {viewer.notice && <Note message={viewer.notice} tone="warn" />}
        {viewer.error && (viewer.mode === 'diff' ? <Note message={viewer.error} tone="warn" /> : (
          <Note
            message={viewer.error}
            tone="error"
            actionLabel={t('重试')}
            onAction={() => void (file && !project ? loadMore()
              : openFile({ path: viewer.path, ...(viewer.line ? { line: viewer.line } : {}) }, project ? { project } : terminal))}
          />
        ))}
        {viewer.loading && <Loading text={imageRequested ? t('正在读取图片…') : t('正在读取文件…')} />}

        {viewer.mode === 'diff' && viewer.diff !== null && (
          <>
            <div className="mb-2 flex flex-wrap items-center gap-2 text-[11px] text-qn-muted">
              {viewer.diffTruncated && <Badge tone="warn">{t('已截断')}</Badge>}
              <Button
                variant="ghost"
                className="ml-auto px-3 py-1 text-xs"
                onClick={() => void openFile({ path: viewer.path }, terminal)}
              >
                {t('查看文件')}
              </Button>
            </div>
            <DiffView text={viewer.diff} />
          </>
        )}

        {viewer.mode === 'file' && file && (
          <>
            <div className="mb-2 flex flex-wrap items-center gap-2 text-[11px] text-qn-muted">
              <span>{formatBytes(file.size)}</span>
              {viewer.line && <span>{t('· 第 {line} 行', { line: viewer.line })}</span>}
              {file.truncated && !overLimit && <Badge tone="warn">{t('已截断')}</Badge>}
              <div className="ml-auto flex shrink-0 items-center">
                {kind === 'text' && (
                  <Button variant="ghost" className="shrink-0 px-3 text-xs" disabled={!file.content}
                    onClick={(event) => void copyWithFeedback(file.content, {
                      from: event.currentTarget,
                      success: file.truncated ? t('文件未完整加载，仅复制了已加载的内容') : t('已复制全文'),
                      // 系统提示不会说明只复制了一部分，截断时保留应用内提示。
                      showSuccessInApp: file.truncated,
                    })}>
                    <Copy size={16} strokeWidth={1.75} aria-hidden />
                    {t('复制全文')}
                  </Button>
                )}
                {desktopId && download && (
                  <FileDownloadButton key={JSON.stringify([desktopId, viewer.targetId, download.project.id, download.path])}
                    desktopId={desktopId} project={download.project} path={download.path} name={title} size={file.size} />
                )}
              </div>
            </div>
            {overLimit && <Note message={t('文件超过 2 MiB，可下载后查看。')} tone="warn" />}
            {kind === 'image' && (
              <ZoomableImage key={file.path} src={imageDataUrl(file.content, file.path)} alt={title}
                downloadName={!download && !file.truncated ? title : undefined}
                error={<Note message={t('无法显示这张图片，文件内容可能不完整')} tone="warn" />} />
            )}
            {pdfRef && <iframe title={title} ref={pdfRef} className="min-h-0 w-full flex-1 border-0" />}
            {kind === 'binary' && (
              <Note message={t('这是二进制文件，无法以文本显示。')} />
            )}
            {preview && markdown && (
              <FileActionsContext.Provider value={markdownActions}>
                <div ref={markdownRef} className="qn-markdown qn-markdown-file break-words text-sm">
                  <Markdown text={markCallouts(fenceFrontMatter(file.content))} streaming={false} filePreview={{ line: viewer.line, container: markdownRef }} />
                </div>
              </FileActionsContext.Provider>
            )}
            {preview && mermaid && <MermaidBlock key={viewKey} code={file.content} file />}
            {kind === 'text' && isHtmlPath(viewer.path) && file.size > MAX_HTML_PREVIEW_BYTES && (
              <Note message={t('文件超过 10 MiB，无法预览 HTML，已显示源码')} />
            )}
            {htmlPreview && <HtmlPreview content={file.content} title={title} desktopId={desktopId}
              targetId={viewer.targetId} path={viewer.path} />}
            {kind === 'text' && !preview && <TextView content={file.content} line={viewer.line} />}
            {kind === 'text' && file.truncated && !project && (
              <div className="mt-3 flex items-center gap-2">
                <span className="min-w-0 flex-1 text-[11px] text-qn-muted">
                  {t('已显示 {shown} / {total}', { shown: formatBytes(file.offset + file.length), total: formatBytes(file.size) })}
                </span>
                <Button onClick={() => void loadMore()} disabled={viewer.loadingMore}>
                  {viewer.loadingMore ? t('加载中…') : t('加载更多')}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
  // 项目文件列表和全屏终端位于浏览器顶层，预览也用弹窗，返回时可回到原处。
  return modal
    ? <Dialog title={label} placement="full" hideHeader onClose={close}>{content}</Dialog>
    : content
}
