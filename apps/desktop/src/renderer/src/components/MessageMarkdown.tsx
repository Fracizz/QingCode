import { Children, createContext, isValidElement, memo, useContext, useMemo, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { splitMarkdownBlocks, t } from '@qn/codex-client'
import { createMarkdownLink, PathText, qnUrlTransform, type LinkContext } from '../features/files'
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

function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const linked = useContext(LinkedImageContext)
  return src && !linked && RASTER_IMAGE_URL.test(src)
    ? <MessageImage src={src} label={alt || t('图片')} inline />
    : <img src={src} alt={alt} />
}

function markdownComponents(streaming: boolean, context: LinkContext | null): Components {
  const MarkdownLink = createMarkdownLink(() => context)
  return {
    // 本地文件链接在文件面板打开；外链仍走系统浏览器（main 的 setWindowOpenHandler）。
    a: (props) => <LinkedImageContext.Provider value><MarkdownLink {...props} /></LinkedImageContext.Provider>,
    img: ({ src, alt }) => <MarkdownImage src={src} alt={alt} />,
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
        <code className={`rounded-md bg-qn-fg/[0.07] px-1.5 py-0.5 font-mono text-[0.86em] ${className ?? ''}`}>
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
const MarkdownBlock = memo(function MarkdownBlock({ text, components }: { text: string; components: Components }) {
  return (
    <ReactMarkdown remarkPlugins={remarkPlugins} components={components}
      urlTransform={(value, key) => key === 'src' && RASTER_IMAGE_URL.test(value) ? value : qnUrlTransform(value)}>
      {text}
    </ReactMarkdown>
  )
})

/** 流式消息按块渲染：已完成的块文本不变、走 memo，每个增量只重新解析末尾一块。 */
function StreamingMarkdown({ text, components }: { text: string; components: Components }) {
  const blocks = useMemo(() => splitMarkdownBlocks(text), [text])
  return blocks.map((block, index) => <MarkdownBlock key={index} text={block} components={components} />)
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
        {streaming ? <StreamingMarkdown text={text} components={components} /> : <MarkdownBlock text={text} components={components} />}
      </RenderBoundary>
    </ImagePreviewGroup>
  )
})
