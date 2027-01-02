import { Image } from 'lucide-react'
import { Children, createContext, isValidElement, memo, startTransition, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { ASYNC_MARKDOWN_LIMIT, canKeepMarkdownPreview, inlineHtmlReferenceInParagraph, isWebLink, markdownPreview, previewSandboxFile, replyListFiles, sandboxImagePath, SANDBOX_SCHEME, STREAM_MARKDOWN_BLOCK_LIMIT, t, visualizeReferenceInParagraph, VISUALIZE_REFERENCE_PREFIX, type InlineHtmlReference, type MarkdownPreview } from '@qn/codex-client'
import { createMarkdownParser, markdownTreePlugin, type MarkdownTree } from '@qn/codex-client/browser/markdownWorker'
import { addMarkdownSourceLines, markdownSourceStart, scrollToMarkdownLine } from '@qn/codex-client/browser/markdownSourceLines'
import { addHeadingIds } from '@qn/codex-client/browser/markdownHeadings'
import { markdownCallouts } from '@qn/codex-client/browser/markdownCallouts'
import { markdownFileHtml } from '@qn/codex-client/browser/markdownFileHtml'
import { allowLocalUrl, basename, isImagePath, parseFileHref, resolvePath, segmentPaths, type FileLocation } from '../fileLinks'
import { InlineHtml, type PageSource } from './InlineHtml'
import { ImagePreviewGroup, ImageThumbnail } from './ImageThumbnail'
import { MessageCopyButton } from './MessageActions'
import { MessageLink } from './MessageLink'
import { MermaidBlock } from './MermaidBlock'
import { MessageTable } from './MessageTable'
import { Badge, Button, Loading } from './ui'

/** 消息里的路径按会话 cwd 解析，点击后在只读查看页打开；没有提供时路径只是普通文本。 */
export type FileActions = {
  cwd: string
  loadImage?: (path: string) => Promise<string | null>
  downloadSandbox?: (path: string) => void
  skillPath?: (name: string) => string | undefined
  /** 回复中的网页从哪里读取；没有提供时只显示打开网页的卡片。 */
  page?: PageSource
  openFile: (location: FileLocation) => void
  openDiff: (path: string, diff?: string) => void
  annotateDiff?: (quote: string) => void
  diffHasSourceLines?: boolean
}

export const FileActionsContext = createContext<FileActions | null>(null)

type SandboxImageLoader = (url: string, thumbnail?: boolean) => Promise<string | null>
export const SandboxImageLoaderContext = createContext<SandboxImageLoader | null>(null)

const LinkedContentContext = createContext(false)
const MarkdownPreviewContext = createContext(false)
const RASTER_IMAGE_URL = /^data:image\/(?:jpeg|png|gif|webp);base64,/i
const WEB_IMAGE_URL = /^(?:https?:)?\/\//i
const MESSAGE_IMAGE_CLASS = 'qn-message-image max-h-36 max-w-full rounded-xl object-contain'

export function canPreviewMessageImage(src: string): boolean {
  return WEB_IMAGE_URL.test(src) || RASTER_IMAGE_URL.test(src)
}

const urlTransform = (value: string, key: string): string =>
  key === 'src' && (RASTER_IMAGE_URL.test(value) || SANDBOX_SCHEME.test(value))
    ? value : allowLocalUrl(value, defaultUrlTransform(value))

function SandboxMarkdownImage({ url, alt, children, fallback }: {
  url: string
  alt: string
  children?: ReactNode
  fallback?: ReactNode
}) {
  const streaming = useContext(MarkdownPreviewContext)
  const load = useContext(SandboxImageLoaderContext)
  const actions = useContext(FileActionsContext)
  const linked = useContext(LinkedContentContext)
  const valid = sandboxImagePath(url) !== null
  const placeholder = useRef<HTMLSpanElement>(null)
  const [result, setResult] = useState<{ load: SandboxImageLoader; url: string; src: string | null; unavailable?: boolean }>()
  useEffect(() => {
    if (!load || !valid || streaming || children != null) return
    let active = true
    const read = () => {
      void load(url, true).then((src) => {
        if (active) setResult({ load, url, src: src && RASTER_IMAGE_URL.test(src) ? src : null, unavailable: src === null })
      }, () => { if (active) setResult({ load, url, src: null }) })
    }
    // img 的 lazy 只控制浏览器加载，沙箱原先早在挂载时就由 RPC 取回了整张图片。
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
      if (active && entries.some((entry) => entry.isIntersecting)) {
        observer?.disconnect()
        read()
      }
    })
    if (observer && placeholder.current) observer.observe(placeholder.current)
    else read()
    return () => { active = false; observer?.disconnect() }
  }, [load, url, valid, streaming, children])

  if (!load) return fallback ?? <MessageImage src={url} alt={alt} />
  if (!valid) return <span className="text-qn-muted">{children ?? alt} · {t('无法加载图片')}</span>
  if (streaming) return <span>{children ?? alt}</span>
  const src = result?.load === load && result.url === url ? result.src : undefined
  const location = !linked && actions?.downloadSandbox ? parseFileHref(url, actions.cwd) : null
  const sandbox = location ? { path: location.path, download: () => actions?.downloadSandbox?.(location.path) } : undefined
  const onImageError = () => setResult({ load, url, src: null })
  // 未进入视口的图片也登记到同一消息的看图组，用户可直接滑到下一张原图。
  const content = children ?? (src === undefined
    ? <span ref={placeholder} className="inline-block min-h-5 min-w-5">{alt}</span>
    : !src ? <span>{alt} · {result?.unavailable && !linked ? t('点按查看原图') : t('无法加载图片')}</span> : undefined)
  if (linked) return content ?? <img src={src ?? undefined} alt={alt} className={MESSAGE_IMAGE_CLASS} onError={onImageError} />
  return <ImageThumbnail src={src ?? ''} original={() => load(url)} alt={alt} sandbox={sandbox}
    className={MESSAGE_IMAGE_CLASS} onImageError={onImageError}>{content}</ImageThumbnail>
}

export function MessageImage({ src, alt, buttonRef, onImageError }: {
  src: string
  alt: string
  buttonRef?: (button: HTMLButtonElement | null) => void
  onImageError?: () => void
}) {
  const actions = useContext(FileActionsContext)
  const linked = useContext(LinkedContentContext)
  const external = WEB_IMAGE_URL.test(src)
  if (canPreviewMessageImage(src)) {
    // Markdown 图片若已包在链接内，沿用链接动作，避免嵌套交互目标。
    return linked
      ? <img src={src} alt={alt} className={MESSAGE_IMAGE_CLASS} loading="lazy" onError={onImageError} />
      : <ImageThumbnail src={src} alt={alt} className={MESSAGE_IMAGE_CLASS} loading="lazy"
        externalHref={external ? src : undefined} buttonRef={buttonRef} onImageError={onImageError} />
  }
  const location = actions && !linked ? parseFileHref(src, actions.cwd) : null
  if (actions && location && isImagePath(location.path)) {
    return (
      <Button variant="ghost" className="max-w-full" onClick={() => actions.openFile(location)} aria-label={t('查看图片：{alt}', { alt })}>
        <Image size={16} className="shrink-0" aria-hidden />
        <span className="min-w-0 truncate">{alt}</span>
      </Button>
    )
  }
  return <Badge>{alt}</Badge>
}

/** 行内代码里的 `src/a.ts:42` 之类片段变成可点链接。 */
function PathText({ text, actions }: { text: string; actions: FileActions }) {
  const segments = segmentPaths(text)
  if (!segments.some((segment) => segment.match)) return <>{text}</>
  return (
    <>
      {segments.map((segment, index) => {
        const match = segment.match
        if (!match) return <span key={index}>{segment.text}</span>
        const location = parseFileHref(match.raw, actions.cwd) ?? { path: resolvePath(match.path, actions.cwd) }
        return (
          <MessageLink key={index} link={{ kind: 'file', path: location.path, reference: match.line ? match.raw : undefined,
            open: () => actions.openFile({ ...location, ...(match.line ? { line: match.line } : {}) }) }}>
            {segment.text}
          </MessageLink>
        )
      })}
    </>
  )
}

function InlineCodeText({ text, actions }: { text: string; actions: FileActions }) {
  const preview = useContext(MarkdownPreviewContext)
  const linked = useContext(LinkedContentContext)
  return preview || linked ? text : <PathText text={text} actions={actions} />
}

/** 代码块：顶部一行语言名和复制，与电脑版一致。语言名由样式绘制，复制整条回复或选中文字时不会混进正文。 */
const MarkdownPre: NonNullable<Components['pre']> = ({ children, node, ...props }) => {
  const preview = useContext(MarkdownPreviewContext)
  const pre = useRef<HTMLPreElement>(null)
  const child = Children.toArray(children)[0]
  if (!preview && isValidElement<{ className?: string; children?: ReactNode }>(child) &&
    child.props.className?.toLowerCase() === 'language-mermaid' && typeof child.props.children === 'string') {
    const diagram = <MermaidBlock code={child.props.children} />
    return node?.properties[markdownSourceStart] === undefined ? diagram
      : <div data-qn-source-start={node.position?.start.line} data-qn-source-end={node.position?.end.line}>{diagram}</div>
  }
  const lang = isValidElement<{ className?: string }>(child) ? /(?:^|\s)language-(\S+)/.exec(child.props.className ?? '')?.[1] : undefined
  return (
    <div className="qn-code-block">
      <div className="qn-code-block-head" data-lang={lang ?? t('代码')}>
        <MessageCopyButton text={() => pre.current?.textContent?.replace(/\n$/, '') ?? ''} label={t('复制代码')} className="qn-code-copy" />
      </div>
      <pre {...props} ref={pre} className="qn-pre qn-scroll">{children}</pre>
    </div>
  )
}

function FileImage({ src, path, load, alt, width }: {
  src: string; path?: string; load: NonNullable<FileActions['loadImage']>; alt: string; width?: number
}) {
  const linked = useContext(LinkedContentContext)
  const ref = useRef<HTMLSpanElement>(null)
  const [url, setUrl] = useState<string | null | undefined>(path ? undefined : src)
  useEffect(() => {
    if (!path) return
    let active = true
    const read = () => void load(path).catch(() => null).then((value) => {
      if (active) setUrl(value)
    })
    // 长文档只读取即将进入视口的图片，避免打开文件时一次发出大量远程请求。
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer?.disconnect()
        read()
      }
    }, { rootMargin: '200px' })
    if (observer && ref.current) observer.observe(ref.current)
    else read()
    return () => { active = false; observer?.disconnect() }
  }, [load, path])
  if (url === null) return path && !linked ? <MessageImage src={src} alt={alt} /> : <span>{alt}</span>
  if (!url) return <span ref={ref}>{alt}</span>
  const onError = () => setUrl(null)
  return linked ? <img src={url} width={width} alt={alt} loading="lazy" onError={onError} />
    : <ImageThumbnail src={url} alt={alt} downloadName={path} width={width} loading="lazy" onImageError={onError}
        externalHref={WEB_IMAGE_URL.test(url) ? url : undefined} />
}

type FileContainer = RefObject<HTMLDivElement | null>

function markdownComponents(actions: FileActions | null, source: string, fileContainer?: FileContainer): Components {
  const listed = replyListFiles(source, actions?.cwd ?? '')
  return {
    // 空 href 会让 WebView 重新加载对话，因此只有能处理的地址才保留点击动作。
    a: ({ href, children }) => {
      if (!href) return children
      const linked = <LinkedContentContext.Provider value>{children}</LinkedContentContext.Provider>
      const externalHref = href.startsWith('//') ? `${window.location.protocol === 'http:' ? 'http:' : 'https:'}${href}` : href
      if (isWebLink(externalHref)) return <MessageLink link={{ kind: 'web', href: externalHref }}>{linked}</MessageLink>
      if (/^(?:mailto|tel):/i.test(href)) {
        return <a href={href} target="_blank" rel="noreferrer" className="text-qn-accent underline">{linked}</a>
      }
      if (href.startsWith('#')) return <a href={href} className="text-qn-accent underline" onClick={fileContainer ? (event) => {
        event.preventDefault()
        let id = href.slice(1)
        try { id = decodeURIComponent(id) } catch { /* 保留原锚点 */ }
        const target = id ? Array.from(fileContainer.current?.querySelectorAll('[id]') ?? []).find((item) => item.id === id)
          : fileContainer.current
        target?.scrollIntoView({ block: 'start' })
      } : undefined}>{linked}</a>
      const location = actions ? parseFileHref(href, actions.cwd) : null
      const download = actions?.downloadSandbox && location && SANDBOX_SCHEME.test(href)
        ? () => actions.downloadSandbox?.(location.path) : undefined
      const fileLink = actions && location
        ? <MessageLink link={{ kind: 'file', path: location.path, reference: location.line ? href : undefined,
          download, downloadOnly: !!download && !previewSandboxFile(location.path, navigator.pdfViewerEnabled),
          open: () => actions.openFile(location) }}>{linked}</MessageLink>
        : children
      const imagePath = sandboxImagePath(href)
      if (!imagePath) return fileLink
      const label = Children.toArray(children)
        .map((child) => typeof child === 'string' || typeof child === 'number' ? String(child) : '').join('').trim() || basename(imagePath)
      return <SandboxMarkdownImage key={href} url={href} alt={label} fallback={fileLink}>
        {Children.count(children) ? linked : label}
      </SandboxMarkdownImage>
    },
    img: ({ src, alt, width }) => {
      const label = alt || t('图片')
      if (src && SANDBOX_SCHEME.test(src)) return <SandboxMarkdownImage key={src} url={src} alt={label} />
      if (src && actions?.loadImage) {
        const direct = canPreviewMessageImage(src)
        const path = direct ? undefined : parseFileHref(src, actions.cwd)?.path
        if (direct || (path && isImagePath(path))) {
          return <FileImage key={path ?? src} src={src} path={path} load={actions.loadImage} alt={label}
            width={width ? Number(width) : undefined} />
        }
      }
      return <MessageImage src={src ?? ''} alt={label} />
    },
    pre: MarkdownPre,
    code: ({ className, children, node }) => {
      const path = node?.position && listed.get(node.position.start.line)
      return <code className={`qn-inline-code ${className ?? ''}`}>
        {actions && path ? <MessageLink link={{ kind: 'file', path, open: () => actions.openFile({ path }) }}>{children}</MessageLink>
          : actions && typeof children === 'string' ? <InlineCodeText text={children} actions={actions} /> : children}
      </code>
    },
    ...(!fileContainer ? {
      table: ({ children }) => <MessageTable>{children}</MessageTable>,
      // 短内容（数字、增删行数、是否）不折行，窄屏上由长文字列让出宽度。
      td: ({ node: _node, ...props }) => <td {...props}
        className={typeof props.children === 'string' && props.children.length <= 8 ? 'whitespace-nowrap' : undefined} />,
    } : {
      table: ({ children, node: _node, ...props }) => (
        <div className="overflow-x-auto">
          <table {...props} className="my-2 w-full border-collapse text-xs">{children}</table>
        </div>
      ),
      // 其余属性带着列对齐和合并单元格，丢掉后右对齐的数字列会变成左对齐。
      th: ({ node: _node, ...props }) => <th {...props} className="border border-qn-divider px-2 py-1 text-left" />,
      td: ({ node: _node, ...props }) => <td {...props} className="border border-qn-divider px-2 py-1" />,
    }),
  }
}

const remarkPlugins = [remarkGfm]
const parseLongMarkdown = createMarkdownParser(() => new Worker(new URL('./markdown.worker.ts', import.meta.url), { type: 'module' }))

function PageReference({ inline, reference, children }: {
  inline: InlineHtmlReference | null; reference: InlineHtmlReference | null; children: ReactNode
}) {
  const actions = useContext(FileActionsContext)
  if (inline && actions) return <InlineHtml source={actions.page} path={inline.path} title={inline.title ?? basename(inline.path)} openFile={actions.openFile} />
  if (!reference) return <p>{children}</p>
  const label = reference.title ? t('查看预览：{name}', { name: reference.title }) : t('查看预览')
  return <p>{actions
    ? <MessageLink link={{ kind: 'file', path: reference.path, open: () => actions.openFile({ path: reference.path }) }}>{label}</MessageLink>
    : label}</p>
}

/** 单块 Markdown：memo 后文本和组件不变就跳过重新解析。 */
const MarkdownBlock = memo(function MarkdownBlock({ text, components, actions, tree, preview, showSourceLines, file }: {
  text: string
  components: Components
  actions: FileActions | null
  tree?: MarkdownTree | null
  preview?: boolean
  showSourceLines?: boolean
  file?: boolean
}) {
  // 段落组件只随正文变化。文件操作更新时不重建，已经显示的网页才不会重新加载。
  const paragraph = useMemo<Components['p']>(() => {
    if (!text.includes(VISUALIZE_REFERENCE_PREFIX) && !text.includes(' "inline")')) return undefined
    return ({ children, node, ...props }) => {
      const inline = file || preview ? null : inlineHtmlReferenceInParagraph(text, node?.position)
      const reference = visualizeReferenceInParagraph(text, node?.position)
      if (!inline && !reference) return <p {...props}>{children}</p>
      return <PageReference inline={inline} reference={reference}>{children}</PageReference>
    }
  }, [text, preview, file])
  const blockComponents = useMemo(() => paragraph ? { ...components, p: paragraph } : components, [components, paragraph])
  if (preview && text.length > STREAM_MARKDOWN_BLOCK_LIMIT) return <div className="whitespace-pre-wrap wrap-anywhere">{text}</div>
  return (
    <ReactMarkdown remarkPlugins={tree ? undefined : remarkPlugins} components={blockComponents} urlTransform={urlTransform}
      rehypePlugins={[...(tree ? [markdownTreePlugin(tree)] : []), ...(file ? [markdownCallouts, markdownFileHtml, addHeadingIds] : []),
        ...(showSourceLines ? [addMarkdownSourceLines] : [])]}>
      {tree ? '' : text}
    </ReactMarkdown>
  )
})

function StreamingMarkdown({ blocks: { settled, tail }, components, actions }: {
  blocks: MarkdownPreview; components: Components; actions: FileActions | null
}) {
  return <>
    {settled.map((block, index) => <MarkdownBlock key={index} text={block} components={components} actions={actions} preview />)}
    {tail !== undefined && <MarkdownBlock key={settled.length} text={tail} components={components} actions={actions} preview />}
  </>
}

/** 流式只格式化短块，长回复完成时在 Worker 中恢复整篇 Markdown 的语义。 */
export const Markdown = memo(function Markdown({ text, streaming, filePreview }: {
  text: string
  streaming: boolean
  filePreview?: { line: number | null; container: FileContainer }
}): ReactNode {
  const actions = useContext(FileActionsContext)
  const previous = useRef<MarkdownPreview>(undefined)
  const [parsed, setParsed] = useState<{ text: string; tree: MarkdownTree | null }>()
  const long = text.length > ASYNC_MARKDOWN_LIMIT
  const canReuse = long && previous.current !== undefined && text.startsWith(previous.current.text)
  const blocks = streaming || canReuse ? markdownPreview(text, previous.current) : undefined
  if (streaming) previous.current = blocks
  const keepBlocks = !streaming && canReuse && blocks && canKeepMarkdownPreview(blocks)
  const needsWorker = !streaming && long && !keepBlocks
  const preview = streaming || (needsWorker && parsed?.text !== text)
  const useBlocks = blocks && (preview || keepBlocks)
  const { line, container } = filePreview ?? {}
  const locatedText = line && !preview ? text : null
  useEffect(() => {
    if (!needsWorker) return
    let active = true
    void parseLongMarkdown(text).then((tree) => {
      if (active) startTransition(() => setParsed({ text, tree }))
    })
    return () => { active = false }
  }, [needsWorker, text])
  useEffect(() => {
    if (locatedText !== null && line && container) scrollToMarkdownLine(container.current, line)
  }, [container, line, locatedText])
  const source = preview || useBlocks || filePreview ? '' : text
  const components = useMemo(() => markdownComponents(actions, source, container), [actions, source, container])
  if (preview && filePreview) return <Loading text={t('正在读取文件…')} />
  return (
    <ImagePreviewGroup>
      <MarkdownPreviewContext.Provider value={preview}>
        {useBlocks ? <StreamingMarkdown blocks={blocks} components={components} actions={actions} />
          : preview ? <div className="whitespace-pre-wrap wrap-anywhere">{text}</div>
          : <MarkdownBlock text={text} components={components} actions={actions} tree={needsWorker ? parsed?.tree : undefined}
              file={!!filePreview} showSourceLines={!!line} />}
      </MarkdownPreviewContext.Provider>
    </ImagePreviewGroup>
  )
})
