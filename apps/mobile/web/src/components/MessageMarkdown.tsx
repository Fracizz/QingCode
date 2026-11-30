import { Image } from 'lucide-react'
import { createContext, memo, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { parseVisualizeReference, sandboxImagePath, SANDBOX_SCHEME, splitMarkdownBlocks, t } from '@qn/codex-client'
import { allowLocalUrl, isImagePath, parseFileHref, resolvePath, segmentPaths, type FileLocation } from '../fileLinks'
import { ImagePreviewGroup, ImageThumbnail } from './ImageThumbnail'
import { Badge, Button } from './ui'

/** 消息里的路径按会话 cwd 解析，点击后在只读查看页打开；没有提供时路径只是普通文本。 */
export type FileActions = {
  cwd: string
  skillPath?: (name: string) => string | undefined
  openFile: (location: FileLocation) => void
  openDiff: (path: string, diff?: string) => void
}

export const FileActionsContext = createContext<FileActions | null>(null)

type SandboxImageLoader = (url: string) => Promise<unknown>
export const SandboxImageLoaderContext = createContext<SandboxImageLoader | null>(null)

const LinkedImageContext = createContext(false)
const RASTER_IMAGE_URL = /^data:image\/(?:jpeg|png|gif|webp);base64,/i
const WEB_IMAGE_URL = /^(?:https?:)?\/\//i
const MESSAGE_IMAGE_CLASS = 'max-h-36 max-w-full rounded-lg object-contain'

export function canPreviewMessageImage(src: string): boolean {
  return WEB_IMAGE_URL.test(src) || RASTER_IMAGE_URL.test(src)
}

const urlTransform = (value: string, key: string): string =>
  key === 'src' && (RASTER_IMAGE_URL.test(value) || SANDBOX_SCHEME.test(value))
    ? value : allowLocalUrl(value, defaultUrlTransform(value))

function SandboxMarkdownImage({ url, alt, streaming }: { url: string; alt: string; streaming: boolean }) {
  const load = useContext(SandboxImageLoaderContext)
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
  if (!load) return <MessageImage src={url} alt={alt} />
  const src = result?.load === load ? result?.src : undefined
  if (!valid || src === null) return <span className="text-qn-muted">{alt} · {t('无法加载图片')}</span>
  if (streaming || !src) return <span>{alt}</span>
  return <MessageImage src={src} alt={alt} onImageError={() => setResult({ load, src: null })} />
}

export function MessageImage({ src, alt, buttonRef, onImageError }: {
  src: string
  alt: string
  buttonRef?: (button: HTMLButtonElement | null) => void
  onImageError?: () => void
}) {
  const actions = useContext(FileActionsContext)
  const linked = useContext(LinkedImageContext)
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
          <PathLink key={index} onOpen={() => actions.openFile({ ...location, ...(match.line ? { line: match.line } : {}) })}>
            {segment.text}
          </PathLink>
        )
      })}
    </>
  )
}

/**
 * 文件链接用行内元素而不是 button：button 在 WebView 里总是行内块，长路径会整块换到下一行、
 * 折行后还居中显示。行内 span 跟随正文自然断行，键盘仍可聚焦并用回车或空格打开。
 */
function PathLink({ onOpen, children }: { onOpen: () => void; children: ReactNode }) {
  return (
    <span role="link" tabIndex={0} className="qn-path-link" onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onOpen()
      }}>
      {children}
    </span>
  )
}

function markdownComponents(actions: FileActions | null, streaming: boolean): Components {
  return {
    // 空 href 会让 WebView 重新加载对话，因此只有能处理的地址才保留点击动作。
    a: ({ href, children }) => {
      if (!href) return children
      const linked = <LinkedImageContext.Provider value>{children}</LinkedImageContext.Provider>
      if (WEB_IMAGE_URL.test(href) || /^(?:https?|mailto|tel):/i.test(href)) {
        return <a href={href} target="_blank" rel="noreferrer" className="text-qn-accent underline">{linked}</a>
      }
      if (href.startsWith('#')) return <a href={href} className="text-qn-accent underline">{linked}</a>
      const location = actions ? parseFileHref(href, actions.cwd) : null
      if (!actions || !location) return children
      return <PathLink onOpen={() => actions.openFile(location)}>{linked}</PathLink>
    },
    img: ({ src, alt }) => src && SANDBOX_SCHEME.test(src)
      ? <SandboxMarkdownImage key={src} url={src} alt={alt || t('图片')} streaming={streaming} />
      : <MessageImage src={src ?? ''} alt={alt || t('图片')} />,
    pre: ({ children }) => <pre className="qn-pre">{children}</pre>,
    code: ({ className, children }) => (
      <code className={`qn-inline-code ${className ?? ''}`}>
        {/* 流式输出时文本还在变，等完成后再识别路径，避免链接闪动。 */}
        {actions && !streaming && typeof children === 'string' ? <PathText text={children} actions={actions} /> : children}
      </code>
    ),
    table: ({ children }) => (
      <div className="overflow-x-auto">
        <table className="my-2 w-full border-collapse text-xs">{children}</table>
      </div>
    ),
    th: ({ children }) => <th className="border border-qn-divider px-2 py-1 text-left">{children}</th>,
    td: ({ children }) => <td className="border border-qn-divider px-2 py-1">{children}</td>,
  }
}

const remarkPlugins = [remarkGfm]

/** 单块 Markdown：memo 后文本和组件不变就跳过重新解析。 */
const MarkdownBlock = memo(function MarkdownBlock({ text, components, actions }: {
  text: string
  components: Components
  actions: FileActions | null
}) {
  const blockComponents = useMemo<Components>(() => {
    if (!text.includes('\uE200visualize\uE202')) return components
    return {
      ...components,
      p: ({ children, node }) => {
        // 使用段落的原始范围，避免 Markdown 把文件名中的下划线等字符拆开。
        const start = node?.position?.start.offset
        const end = node?.position?.end.offset
        const reference = start !== undefined && end !== undefined ? parseVisualizeReference(text.slice(start, end)) : null
        if (!reference) return <p>{children}</p>
        const label = reference.title ? t('查看预览：{name}', { name: reference.title }) : t('查看预览')
        return <p>{actions
          ? <PathLink onOpen={() => actions.openFile({ path: reference.path })}>{label}</PathLink>
          : label}</p>
      },
    }
  }, [actions, components, text])
  return (
    <ReactMarkdown remarkPlugins={remarkPlugins} components={blockComponents} urlTransform={urlTransform}>
      {text}
    </ReactMarkdown>
  )
})

/**
 * 消息 Markdown。memo：会话里任一消息更新都会重渲染整列消息，文本没变的不必重新解析。
 * 流式时按块渲染，已完成的块走缓存，每个增量只重新解析末尾一块；结束后整条解析一次。
 */
export const Markdown = memo(function Markdown({ text, streaming }: { text: string; streaming: boolean }): ReactNode {
  const actions = useContext(FileActionsContext)
  const components = useMemo(() => markdownComponents(actions, streaming), [actions, streaming])
  const blocks = useMemo(() => streaming ? splitMarkdownBlocks(text) : null, [streaming, text])
  return (
    <ImagePreviewGroup>
      {blocks ? blocks.map((block, index) => <MarkdownBlock key={index} text={block} components={components} actions={actions} />)
        : <MarkdownBlock text={text} components={components} actions={actions} />}
    </ImagePreviewGroup>
  )
})
