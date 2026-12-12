import { Image } from 'lucide-react'
import { Children, createContext, isValidElement, memo, startTransition, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { ASYNC_MARKDOWN_LIMIT, canKeepMarkdownPreview, isWebLink, markdownPreview, previewSandboxFile, sandboxImagePath, SANDBOX_SCHEME, STREAM_MARKDOWN_BLOCK_LIMIT, t, visualizeReferenceInParagraph, VISUALIZE_REFERENCE_PREFIX, type MarkdownPreview } from '@qn/codex-client'
import { createMarkdownParser, markdownTreePlugin, type MarkdownTree } from '@qn/codex-client/browser/markdownWorker'
import { addMarkdownSourceLines, markdownSourceStart, scrollToMarkdownLine } from '@qn/codex-client/browser/markdownSourceLines'
import { allowLocalUrl, basename, isImagePath, parseFileHref, resolvePath, segmentPaths, type FileLocation } from '../fileLinks'
import { ImagePreviewGroup, ImageThumbnail } from './ImageThumbnail'
import { MessageLink } from './MessageLink'
import { MermaidBlock } from './MermaidBlock'
import { MessageTable } from './MessageTable'
import { Badge, Button } from './ui'

/** 消息里的路径按会话 cwd 解析，点击后在只读查看页打开；没有提供时路径只是普通文本。 */
export type FileActions = {
  cwd: string
  downloadSandbox?: (path: string) => void
  skillPath?: (name: string) => string | undefined
  openFile: (location: FileLocation) => void
  openDiff: (path: string, diff?: string) => void
  annotateDiff?: (quote: string) => void
  diffHasSourceLines?: boolean
}

export const FileActionsContext = createContext<FileActions | null>(null)

type SandboxImageLoader = (url: string) => Promise<unknown>
export const SandboxImageLoaderContext = createContext<SandboxImageLoader | null>(null)

const LinkedContentContext = createContext(false)
const MarkdownPreviewContext = createContext(false)
const RASTER_IMAGE_URL = /^data:image\/(?:jpeg|png|gif|webp);base64,/i
const WEB_IMAGE_URL = /^(?:https?:)?\/\//i
const MESSAGE_IMAGE_CLASS = 'max-h-36 max-w-full rounded-lg object-contain'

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
  const [result, setResult] = useState<{ load: SandboxImageLoader; src: string | null }>()
  useEffect(() => {
    if (!load || !valid || streaming) return
    let active = true
    void load(url).then((src) => {
      if (active) setResult({ load, src: typeof src === 'string' && RASTER_IMAGE_URL.test(src) ? src : null })
    }, () => { if (active) setResult({ load, src: null }) })
    return () => { active = false }
  }, [load, url, valid, streaming])

  // 项目文件查看器仍按原方式打开其中的图片链接。
  if (!load) return fallback ?? <MessageImage src={url} alt={alt} />
  const src = result?.load === load ? result?.src : undefined
  if (!valid || src === null) return <span className="text-qn-muted">{children ?? alt} · {t('无法加载图片')}</span>
  if (streaming || !src) return <span>{children ?? alt}</span>
  const location = !linked && valid && actions?.downloadSandbox ? parseFileHref(url, actions.cwd) : null
  const sandbox = location ? { path: location.path, download: () => actions?.downloadSandbox?.(location.path) } : undefined
  if (children != null) return <ImageThumbnail src={src} alt={alt} sandbox={sandbox}>{children}</ImageThumbnail>
  if (sandbox) return <ImageThumbnail src={src} alt={alt} sandbox={sandbox} className={MESSAGE_IMAGE_CLASS} loading="lazy"
    onImageError={() => setResult({ load, src: null })} />
  return <MessageImage src={src} alt={alt} onImageError={() => setResult({ load, src: null })} />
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

const MarkdownPre: NonNullable<Components['pre']> = ({ children, node, ...props }) => {
  const preview = useContext(MarkdownPreviewContext)
  const child = Children.toArray(children)[0]
  if (!preview && isValidElement<{ className?: string; children?: ReactNode }>(child) &&
    child.props.className?.toLowerCase() === 'language-mermaid' && typeof child.props.children === 'string') {
    const diagram = <MermaidBlock code={child.props.children} />
    return node?.properties[markdownSourceStart] === undefined ? diagram
      : <div data-qn-source-start={node.position?.start.line} data-qn-source-end={node.position?.end.line}>{diagram}</div>
  }
  return <pre {...props} className="qn-pre">{children}</pre>
}

function markdownComponents(actions: FileActions | null, interactiveTables: boolean): Components {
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
      if (href.startsWith('#')) return <a href={href} className="text-qn-accent underline">{linked}</a>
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
    img: ({ src, alt }) => src && SANDBOX_SCHEME.test(src)
      ? <SandboxMarkdownImage key={src} url={src} alt={alt || t('图片')} />
      : <MessageImage src={src ?? ''} alt={alt || t('图片')} />,
    pre: MarkdownPre,
    code: ({ className, children }) => (
      <code className={`qn-inline-code ${className ?? ''}`}>
        {/* 流式输出时文本还在变，等完成后再识别路径，避免链接闪动。 */}
        {actions && typeof children === 'string' ? <InlineCodeText text={children} actions={actions} /> : children}
      </code>
    ),
    ...(interactiveTables ? {
      table: ({ children }) => <MessageTable>{children}</MessageTable>,
    } : {
      table: ({ children, node: _node, ...props }) => (
        <div className="overflow-x-auto">
          <table {...props} className="my-2 w-full border-collapse text-xs">{children}</table>
        </div>
      ),
      th: ({ children }) => <th className="border border-qn-divider px-2 py-1 text-left">{children}</th>,
      td: ({ children }) => <td className="border border-qn-divider px-2 py-1">{children}</td>,
    }),
  }
}

const remarkPlugins = [remarkGfm]
const parseLongMarkdown = createMarkdownParser(() => new Worker(new URL('./markdown.worker.ts', import.meta.url), { type: 'module' }))

/** 单块 Markdown：memo 后文本和组件不变就跳过重新解析。 */
const MarkdownBlock = memo(function MarkdownBlock({ text, components, actions, tree, preview, showSourceLines }: {
  text: string
  components: Components
  actions: FileActions | null
  tree?: MarkdownTree | null
  preview?: boolean
  showSourceLines?: boolean
}) {
  const blockComponents = useMemo<Components>(() => {
    if (!text.includes(VISUALIZE_REFERENCE_PREFIX)) return components
    return {
      ...components,
      p: ({ children, node, ...props }) => {
        const reference = visualizeReferenceInParagraph(text, node?.position)
        if (!reference) return <p {...props}>{children}</p>
        const label = reference.title ? t('查看预览：{name}', { name: reference.title }) : t('查看预览')
        return <p {...props}>{actions
          ? <MessageLink link={{ kind: 'file', path: reference.path, open: () => actions.openFile({ path: reference.path }) }}>{label}</MessageLink>
          : label}</p>
      },
    }
  }, [actions, components, text])
  if (preview && text.length > STREAM_MARKDOWN_BLOCK_LIMIT) return <div className="whitespace-pre-wrap wrap-anywhere">{text}</div>
  return (
    <ReactMarkdown remarkPlugins={tree ? undefined : remarkPlugins} components={blockComponents} urlTransform={urlTransform}
      rehypePlugins={[...(tree ? [markdownTreePlugin(tree)] : []), ...(showSourceLines ? [addMarkdownSourceLines] : [])]}>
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
export const Markdown = memo(function Markdown({ text, streaming, interactiveTables = true, sourceLocation }: {
  text: string
  streaming: boolean
  interactiveTables?: boolean
  sourceLocation?: { line: number; container: RefObject<HTMLDivElement | null> }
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
  const { line, container } = sourceLocation ?? {}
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
  const components = useMemo(() => markdownComponents(actions, interactiveTables), [actions, interactiveTables])
  return (
    <ImagePreviewGroup>
      <MarkdownPreviewContext.Provider value={preview}>
        {useBlocks ? <StreamingMarkdown blocks={blocks} components={components} actions={actions} />
          : preview ? <div className="whitespace-pre-wrap wrap-anywhere">{text}</div>
          : <MarkdownBlock text={text} components={components} actions={actions} tree={needsWorker ? parsed?.tree : undefined}
              showSourceLines={line !== undefined} />}
      </MarkdownPreviewContext.Provider>
    </ImagePreviewGroup>
  )
})
