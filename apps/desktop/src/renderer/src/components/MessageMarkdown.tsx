import { Children, createContext, isValidElement, memo, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { basename, imageDataUrl, sandboxImagePath, SANDBOX_IMAGE_ROOT, SANDBOX_SCHEME, splitMarkdownBlocks, t, visualizeReferenceInParagraph, VISUALIZE_REFERENCE_PREFIX } from '@qn/codex-client'
import { createMarkdownLink, PathText, qnUrlTransform, type LinkContext } from '../features/files'
import { openFile } from '../features/workspace/openers'
import { serverCall } from '../features/workspace/serverCall'
import { langFromClassName } from '../lib/highlight'
import { CodeBlock } from './CodeBlock'
import { ImagePreviewGroup } from './ImagePreview'
import { MessageImage } from './MessageImage'
import { RenderBoundary } from './RenderBoundary'
import { useMessageFileContext } from './useMessageFileContext'

function plainText(children: ReactNode): string {
  return Children.toArray(children)
    .map((child) => (typeof child === 'string' || typeof child === 'number' ? String(child) : ''))
    .join('')
}

const LinkedImageContext = createContext(false)
const RASTER_IMAGE_URL = /^data:image\/(?:jpeg|png|gif|webp);base64,/i

function UnavailableImage({ label }: { label: string }) {
  return <span className="text-qn-muted">{t('{label}（图片加载失败）', { label })}</span>
}

function SandboxMarkdownImage({ targetId, path, label, linked, children }: {
  targetId: string; path: string; label: string; linked?: boolean; children?: ReactNode
}) {
  const [src, setSrc] = useState<string | null>()
  useEffect(() => {
    let active = true
    // 复用限定根目录的预览接口，避免读取目录外路径或跟随文件符号链接。
    void serverCall(targetId, 'fs.project.preview', { root: SANDBOX_IMAGE_ROOT, path, encoding: 'base64' }).then((file) => {
      if (!active) return
      setSrc(file.encoding === 'base64' && !file.truncated ? imageDataUrl(file.content, path) || null : null)
    }, () => { if (active) setSrc(null) })
    return () => { active = false }
  }, [targetId, path])

  if (src === undefined) return <span>{children ?? label}</span>
  if (src === null) return <UnavailableImage label={label} />
  if (children != null) return <MessageImage src={src} label={label}>{children}</MessageImage>
  return linked
    ? <img src={src} alt={label} onError={() => setSrc(null)} />
    : <MessageImage src={src} label={label} inline onImageError={() => setSrc(null)} />
}

function MarkdownImage({ src, alt, targetId, streaming }: {
  src?: string; alt?: string; targetId?: string; streaming: boolean
}) {
  const linked = useContext(LinkedImageContext)
  if (src && SANDBOX_SCHEME.test(src)) {
    const label = alt || t('图片')
    const path = sandboxImagePath(src)
    if (!path || !targetId) return <UnavailableImage label={label} />
    if (streaming) return <span>{label}</span>
    return <SandboxMarkdownImage key={`${targetId}:${path}`} targetId={targetId} path={path} label={label} linked={linked} />
  }
  return src && !linked && RASTER_IMAGE_URL.test(src)
    ? <MessageImage src={src} label={alt || t('图片')} inline />
    : <img src={src} alt={alt} />
}

function markdownComponents(streaming: boolean, context: LinkContext | null): Components {
  const MarkdownLink = createMarkdownLink(() => context)
  return {
    // 本地文件链接在文件面板打开；外链仍走系统浏览器（main 的 setWindowOpenHandler）。
    a: (props) => {
      const children = <LinkedImageContext.Provider value>{props.children}</LinkedImageContext.Provider>
      if (props.href && SANDBOX_SCHEME.test(props.href)) {
        const path = sandboxImagePath(props.href)
        if (!path) return children
        const label = plainText(props.children) || basename(path)
        if (!context) return <UnavailableImage label={label} />
        if (streaming) return children
        return <SandboxMarkdownImage key={`${context.targetId}:${path}`} targetId={context.targetId} path={path} label={label}>
          {children}
        </SandboxMarkdownImage>
      }
      return <MarkdownLink {...props}>{children}</MarkdownLink>
    },
    img: ({ src, alt }) => <MarkdownImage src={src} alt={alt} targetId={context?.targetId} streaming={streaming} />,
    // 围栏代码块交给 CodeBlock（语言条 + 复制 + shiki 高亮）；行内代码走下面的 code。
    pre: ({ children }) => {
      const child = Children.toArray(children)[0]
      if (!isValidElement<{ className?: string; children?: ReactNode }>(child)) return <pre className="qn-pre">{children}</pre>
      return (
        <CodeBlock
          code={plainText(child.props.children)}
          lang={langFromClassName(child.props.className)}
          streaming={streaming}
        />
      )
    },
    code: ({ className, children }) => {
      const text = typeof children === 'string' ? children : null
      return (
        <code className={`qn-inline-code ${className ?? ''}`}>
          {text !== null && context && !streaming ? (
            <PathText text={text} targetId={context.targetId} cwd={context.cwd} />
          ) : (
            children
          )}
        </code>
      )
    },
    table: ({ children }) => (
      <div className="qn-message-table qn-scroll my-3 overflow-x-auto rounded-lg border border-qn-border">
        <table className="w-full border-collapse text-[0.93em]">{children}</table>
      </div>
    ),
    th: ({ children }) => <th className="border-b border-qn-border bg-qn-fg/[0.03] px-3 py-1.5 text-left font-medium">{children}</th>,
    td: ({ children }) => <td className="border-b border-qn-border/60 px-3 py-1.5">{children}</td>,
  }
}

const remarkPlugins = [remarkGfm]

/** 单块 Markdown：memo 后文本和组件不变就跳过重新解析。 */
const MarkdownBlock = memo(function MarkdownBlock({ text, components, targetId }: {
  text: string
  components: Components
  targetId?: string
}) {
  const blockComponents = useMemo<Components>(() => {
    if (!text.includes(VISUALIZE_REFERENCE_PREFIX)) return components
    return {
      ...components,
      p: ({ children, node }) => {
        const reference = visualizeReferenceInParagraph(text, node?.position)
        if (!reference) return <p>{children}</p>
        const label = reference.title ? t('查看预览：{name}', { name: reference.title }) : t('查看预览')
        return <p>{targetId ? (
          <button type="button" className="text-start text-qn-accent underline-offset-2 hover:underline"
            onClick={() => openFile({ targetId, path: reference.path, preview: true })}>{label}</button>
        ) : label}</p>
      },
    }
  }, [components, targetId, text])
  return (
    <ReactMarkdown remarkPlugins={remarkPlugins} components={blockComponents}
      urlTransform={(value, key) => ((key === 'src' || key === 'href') && SANDBOX_SCHEME.test(value)) ||
        (key === 'src' && RASTER_IMAGE_URL.test(value))
        ? value : qnUrlTransform(value)}>
      {text}
    </ReactMarkdown>
  )
})

/** 流式消息按块渲染：已完成的块文本不变、走 memo，每个增量只重新解析末尾一块。 */
function StreamingMarkdown({ text, components, targetId }: { text: string; components: Components; targetId?: string }) {
  const blocks = useMemo(() => splitMarkdownBlocks(text), [text])
  return blocks.map((block, index) => <MarkdownBlock key={index} text={block} components={components} targetId={targetId} />)
}

// 对话实时更新会重建消息操作回调，未变化的正文无需重新解析 Markdown。
export const ReplyMarkdown = memo(function ReplyMarkdown({ text, streaming }: { text: string; streaming: boolean }) {
  const context = useMessageFileContext()
  const components = useMemo(() => markdownComponents(streaming, context), [streaming, context])
  return (
    // 流式解析失败后继续显示原文，最后一帧再尝试格式化。
    <ImagePreviewGroup>
      <RenderBoundary
        key={streaming ? 'streaming' : 'complete'}
        fallback={<div className="whitespace-pre-wrap wrap-anywhere">{text}</div>}
      >
        {streaming ? <StreamingMarkdown text={text} components={components} targetId={context?.targetId} />
          : <MarkdownBlock text={text} components={components} targetId={context?.targetId} />}
      </RenderBoundary>
    </ImagePreviewGroup>
  )
})
