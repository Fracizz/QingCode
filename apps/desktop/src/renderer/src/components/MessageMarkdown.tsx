import { Children, createContext, isValidElement, memo, startTransition, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import { ContextMenu } from 'radix-ui'
import { Copy, Download, ExternalLink, FileText } from 'lucide-react'
import remarkGfm from 'remark-gfm'
import { ASYNC_MARKDOWN_LIMIT, basename, canKeepMarkdownPreview, imageDataUrl, previewSandboxFile, markdownPreview, replyListFiles, sandboxFilePath, sandboxImagePath, SANDBOX_IMAGE_ROOT, SANDBOX_SCHEME, STREAM_MARKDOWN_BLOCK_LIMIT, t, inlineHtmlReferenceInParagraph, visualizeReferenceInParagraph, VISUALIZE_REFERENCE_PREFIX, type MarkdownPreview } from '@qn/codex-client'
import { createMarkdownParser, markdownTreePlugin, type MarkdownTree } from '@qn/codex-client/browser/markdownWorker'
import { createMarkdownLink, PathText, qnUrlTransform, type LinkContext } from '../features/files'
import { LinkMenu } from '../features/files/LinkMenu'
import { openFile } from '../features/workspace/openers'
import { downloadProjectFile } from '../features/workspace/download'
import { copyText } from '../lib/clipboard'
import { useTargets } from '../store/targets'
import { useSetting } from '../features/settings'
import { ContextMenuContent, ContextMenuItem } from './primitives'
import { serverCall } from '../features/workspace/serverCall'
import { langFromClassName } from '../lib/highlight'
import { MermaidBlock } from './MermaidBlock'
import { CodeBlock } from './CodeBlock'
import { ImagePreviewGroup } from './ImagePreview'
import { InlineHtml, inlineHtmlFrameUrl } from './InlineHtml'
import { MarkdownTaskCheckbox } from './MarkdownElements'
import { MessageImage } from './MessageImage'
import { MessageTable } from './MessageTable'
import { RenderBoundary } from './RenderBoundary'
import { createReplyMarkdownCache } from './replyMarkdownCache'
import { useMessageFileContext } from './useMessageFileContext'

function plainText(children: ReactNode): string {
  return Children.toArray(children)
    .map((child) => (typeof child === 'string' || typeof child === 'number' ? String(child) : ''))
    .join('')
}

const LinkedContentContext = createContext(false)
const MarkdownPreviewContext = createContext(false)
const RASTER_IMAGE_URL = /^data:image\/(?:jpeg|png|gif|webp);base64,/i

function UnavailableImage({ label }: { label: string }) {
  return <span className="text-qn-muted">{t('{label}（图片加载失败）', { label })}</span>
}

function SandboxMarkdownImage({ targetId, path, label, linked, children }: {
  targetId: string; path: string; label: string; linked?: boolean; children?: ReactNode
}) {
  const preview = useContext(MarkdownPreviewContext)
  const [src, setSrc] = useState<string | null>()
  useEffect(() => {
    if (preview) return
    let active = true
    // 复用限定根目录的预览接口，避免读取目录外路径或跟随文件符号链接。
    void serverCall(targetId, 'fs.project.preview', { root: SANDBOX_IMAGE_ROOT, path, encoding: 'base64' }).then((file) => {
      if (!active) return
      setSrc(file.encoding === 'base64' && !file.truncated ? imageDataUrl(file.content, path) || null : null)
    }, () => { if (active) setSrc(null) })
    return () => { active = false }
  }, [preview, targetId, path])

  if (preview) return children ?? <span>{label}</span>
  if (src === undefined) return <span>{children ?? label}</span>
  if (src === null) return <UnavailableImage label={label} />
  // 另存为按原文件下载，避免重新编码；右键可复制目标机上的路径。
  const fullPath = `${SANDBOX_IMAGE_ROOT}/${path}`
  const save = () => void downloadProjectFile(targetId, SANDBOX_IMAGE_ROOT, fullPath)
  if (children != null) return <>
    <MessageImage src={src} label={label} onSave={save} path={fullPath}>{children}</MessageImage>
    <SandboxDownload path={fullPath} download={save} />
  </>
  return linked
    ? <img src={src} alt={label} onError={() => setSrc(null)} />
    : <MessageImage src={src} label={label} inline onSave={save} path={fullPath} onImageError={() => setSrc(null)} />
}

function SandboxDownload({ path, download }: { path: string; download: () => void }) {
  const label = t('下载 {path}', { path })
  return <button type="button" data-image-skip aria-label={label} data-qn-tip={label} onClick={download}
    className="inline-flex size-5 items-center justify-center rounded align-middle text-qn-accent hover:bg-qn-hover">
    <Download size={14} aria-hidden />
  </button>
}

function SandboxFileLink({ targetId, path, children }: { targetId: string; path: string; children: ReactNode }) {
  const fullPath = `${SANDBOX_IMAGE_ROOT}/${path}`
  const preview = previewSandboxFile(path, navigator.pdfViewerEnabled)
  const download = (openAfterDownload = false) => void downloadProjectFile(targetId, SANDBOX_IMAGE_ROOT, fullPath, openAfterDownload)
  const openInApp = () => openFile({ targetId, path: fullPath, preview: true })
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>
        <span>
          <button type="button" data-qn-tip={preview ? t('预览 {path}', { path: fullPath }) : t('下载 {path}', { path: fullPath })}
            className="inline max-w-full text-start text-qn-accent underline underline-offset-2 hover:decoration-2 focus-visible:outline-2 focus-visible:outline-qn-outline-hover"
            onClick={() => preview ? openInApp() : download()}>
            {children}
          </button>
          <SandboxDownload path={fullPath} download={() => download()} />
        </span>
      </ContextMenu.Trigger>
      <ContextMenuContent aria-label={t('链接操作')}>
        <ContextMenuItem icon={<Download size={14} />} onSelect={() => download()}>{t('下载到本机')}</ContextMenuItem>
        <ContextMenuItem icon={<ExternalLink size={14} />} onSelect={() => download(true)}>{t('下载并打开')}</ContextMenuItem>
        <ContextMenuItem icon={<FileText size={14} />} onSelect={openInApp}>{t('在应用内打开')}</ContextMenuItem>
        <ContextMenuItem icon={<Copy size={14} />} onSelect={() => void copyText(fullPath).then((ok) =>
          useTargets.setState({ notice: ok ? t('已复制路径') : t('复制失败') }))}>{t('复制路径')}</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu.Root>
  )
}

function MarkdownImage({ src, alt, targetId }: {
  src?: string; alt?: string; targetId?: string
}) {
  const linked = useContext(LinkedContentContext)
  if (src && SANDBOX_SCHEME.test(src)) {
    const label = alt || t('图片')
    const path = sandboxImagePath(src)
    if (!path || !targetId) return <UnavailableImage label={label} />
    return <SandboxMarkdownImage key={`${targetId}:${path}`} targetId={targetId} path={path} label={label} linked={linked} />
  }
  return src && !linked && RASTER_IMAGE_URL.test(src)
    ? <MessageImage src={src} label={alt || t('图片')} inline />
    : <img src={src} alt={alt} />
}

function MarkdownCodeBlock({ code, lang }: { code: string; lang: string | null }) {
  const preview = useContext(MarkdownPreviewContext)
  if (!preview && lang === 'mermaid') return <MermaidBlock code={code} />
  return <CodeBlock code={code} lang={lang} streaming={preview} />
}

function InlineCodeText({ text, context }: { text: string; context: LinkContext }) {
  const preview = useContext(MarkdownPreviewContext)
  const linked = useContext(LinkedContentContext)
  return preview || linked ? text : <PathText text={text} targetId={context.targetId} cwd={context.cwd} />
}

function markdownComponents(context: LinkContext | null, source: string): Components {
  const listed = replyListFiles(source, context?.cwd ?? '')
  const MarkdownLink = createMarkdownLink(() => context, { previewHtml: true })
  return {
    // 沙箱图片由当前目标读取，其他链接统一使用文件和外链操作。
    a: (props) => {
      const children = <LinkedContentContext.Provider value>{props.children}</LinkedContentContext.Provider>
      if (props.href && SANDBOX_SCHEME.test(props.href)) {
        const path = sandboxImagePath(props.href)
        if (!path) {
          // 非图片沙箱文件（报告 PDF、ZIP、HTML 源稿）原先只剩纯文本，这里给出可点的下载链接。
          const filePath = sandboxFilePath(props.href)
          return filePath && context ? <SandboxFileLink targetId={context.targetId} path={filePath}>{children}</SandboxFileLink> : children
        }
        const label = plainText(props.children) || basename(path)
        if (!context) return <UnavailableImage label={label} />
        return <SandboxMarkdownImage key={`${context.targetId}:${path}`} targetId={context.targetId} path={path} label={label}>
          {children}
        </SandboxMarkdownImage>
      }
      return <MarkdownLink {...props}>{children}</MarkdownLink>
    },
    img: ({ src, alt }) => <MarkdownImage src={src} alt={alt} targetId={context?.targetId} />,
    // 围栏代码块交给 CodeBlock（语言条 + 复制 + shiki 高亮）；行内代码走下面的 code。
    pre: ({ children }) => {
      const child = Children.toArray(children)[0]
      if (!isValidElement<{ className?: string; children?: ReactNode }>(child)) return <pre className="qn-pre">{children}</pre>
      return (
        <MarkdownCodeBlock
          code={plainText(child.props.children)}
          lang={langFromClassName(child.props.className)}
        />
      )
    },
    code: ({ className, children, node }) => {
      const text = typeof children === 'string' ? children : null
      const path = node?.position && listed.get(node.position.start.line)
      return (
        <code className={`qn-inline-code ${className ?? ''}`}>
          {path ? <MarkdownLink href={path}>{children}</MarkdownLink> : text !== null && context ? (
            <InlineCodeText text={text} context={context} />
          ) : (
            children
          )}
        </code>
      )
    },
    table: ({ children }) => <MessageTable>{children}</MessageTable>,
    input: MarkdownTaskCheckbox,
  }
}

/** 单独成段的 HTML 引用。流式输出期间、关闭设置或环境不支持时显示原来的链接。 */
function HtmlReference({ path, title, children }: { path: string; title: string; children: ReactNode }) {
  const context = useMessageFileContext()
  const streaming = useContext(MarkdownPreviewContext)
  const enabled = useSetting((settings) => settings.general.inlineHtml)
  const src = enabled && !streaming ? inlineHtmlFrameUrl() : null
  if (!src || !context) return <p>{children}</p>
  const { targetId } = context
  return <InlineHtml key={`${targetId}:${path}`} context={context} path={path} title={title} src={src} fallback={children}
    onOpen={() => openFile({ targetId, path, preview: true })} />
}

const remarkPlugins = [remarkGfm]
const parseLongMarkdown = createMarkdownParser(() => new Worker(new URL('./markdown.worker.ts', import.meta.url), { type: 'module' }))
const replyTrees = createReplyMarkdownCache(parseLongMarkdown)

/** 单块 Markdown：memo 后文本和组件不变就跳过重新解析。 */
const MarkdownBlock = memo(function MarkdownBlock({ text, components, targetId, tree, preview }: {
  text: string
  components: Components
  targetId?: string
  tree?: MarkdownTree | null
  preview?: boolean
}) {
  const blockComponents = useMemo<Components>(() => {
    if (!text.includes(VISUALIZE_REFERENCE_PREFIX) && !text.includes(' "inline")')) return components
    return {
      ...components,
      p: ({ children, node }) => {
        const inline = targetId ? inlineHtmlReferenceInParagraph(text, node?.position) : null
        const show = (link: ReactNode) => inline
          ? <HtmlReference path={inline.path} title={inline.title ?? basename(inline.path)}>{link}</HtmlReference>
          : <p>{link}</p>
        const reference = visualizeReferenceInParagraph(text, node?.position)
        if (!reference) return show(children)
        const label = reference.title ? t('查看预览：{name}', { name: reference.title }) : t('查看预览')
        if (!targetId) return <p>{label}</p>
        const open = () => openFile({ targetId, path: reference.path, preview: true })
        return show(<LinkMenu link={{ kind: 'file', targetId, path: reference.path, open }}>
          <button type="button" className="text-start text-qn-accent underline-offset-2 hover:underline" onClick={open}>{label}</button>
        </LinkMenu>)
      },
    }
  }, [components, targetId, text])
  if (preview && text.length > STREAM_MARKDOWN_BLOCK_LIMIT) return <div className="whitespace-pre-wrap wrap-anywhere">{text}</div>
  const parsed = tree ?? (!preview && replyTrees.get(text))
  return (
    <ReactMarkdown remarkPlugins={parsed ? undefined : remarkPlugins} components={blockComponents}
      rehypePlugins={parsed ? [markdownTreePlugin(parsed)] : preview || text.length > ASYNC_MARKDOWN_LIMIT ? undefined
        : [() => (root) => { replyTrees.save(text, JSON.stringify(root.children)) }]}
      urlTransform={(value, key) => ((key === 'src' || key === 'href') && SANDBOX_SCHEME.test(value)) ||
        (key === 'src' && RASTER_IMAGE_URL.test(value))
        ? value : qnUrlTransform(value)}>
      {parsed ? '' : text}
    </ReactMarkdown>
  )
})

/** 流式消息只拆分新追加的行，已完成的解析块继续复用。 */
function StreamingMarkdown({ blocks: { settled, tail }, components, targetId }: {
  blocks: MarkdownPreview; components: Components; targetId?: string
}) {
  return <>
    {settled.map((block, index) => <MarkdownBlock key={index} text={block} components={components} targetId={targetId} preview />)}
    {tail !== undefined && <MarkdownBlock key={settled.length} text={tail} components={components} targetId={targetId} preview />}
  </>
}

// 对话实时更新会重建消息操作回调，未变化的正文无需重新解析 Markdown。
export const ReplyMarkdown = memo(function ReplyMarkdown({ text, streaming }: { text: string; streaming: boolean }) {
  const context = useMessageFileContext()
  const previous = useRef<MarkdownPreview>(undefined)
  const [parsed, setParsed] = useState<{ text: string; tree: MarkdownTree | null }>()
  const long = text.length > ASYNC_MARKDOWN_LIMIT
  const canReuse = long && previous.current !== undefined && text.startsWith(previous.current.text)
  const blocks = streaming || canReuse ? markdownPreview(text, previous.current) : undefined
  if (streaming) previous.current = blocks
  const keepBlocks = !streaming && canReuse && blocks && canKeepMarkdownPreview(blocks)
  // 历史页会一起挂载多条回复。中长正文也交给 Worker，流式收尾仍按已有分块策略处理。
  const history = previous.current === undefined && text.length > STREAM_MARKDOWN_BLOCK_LIMIT
  const needsWorker = !streaming && (history || long) && !keepBlocks
  const cached = useMemo(() => needsWorker ? replyTrees.get(text) : undefined, [needsWorker, text])
  const preview = streaming || (needsWorker && !cached && parsed?.text !== text)
  const useBlocks = blocks && (preview || keepBlocks)
  useEffect(() => {
    if (!needsWorker || cached) return
    let active = true
    void replyTrees.load(text).then((tree) => {
      if (active) startTransition(() => setParsed({ text, tree }))
    })
    return () => { active = false }
  }, [needsWorker, text, cached])
  const source = preview || useBlocks ? '' : text
  const components = useMemo(() => markdownComponents(context, source), [context, source])
  return (
    // 流式解析失败后继续显示原文，最后一帧再尝试格式化。
    <ImagePreviewGroup>
      <RenderBoundary
        key={useBlocks || preview ? 'streaming' : 'complete'}
        fallback={<div className="whitespace-pre-wrap wrap-anywhere">{text}</div>}
      >
        <MarkdownPreviewContext.Provider value={preview}>
          {useBlocks ? <StreamingMarkdown blocks={blocks} components={components} targetId={context?.targetId} />
            : preview ? <div data-markdown-pending className="whitespace-pre-wrap wrap-anywhere">{text}</div>
            : <MarkdownBlock text={text} components={components} targetId={context?.targetId} tree={needsWorker ? cached ?? parsed?.tree : undefined} />}
        </MarkdownPreviewContext.Provider>
      </RenderBoundary>
    </ImagePreviewGroup>
  )
})
