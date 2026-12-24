import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ContextMenu } from 'radix-ui'
import { ArrowDownToLine, MessageSquarePlus } from 'lucide-react'
import ReactMarkdown, { type Components, type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { fenceFrontMatter, isWebLink, markCallouts, t } from '@qn/codex-client'
import { markdownCallouts } from '@qn/codex-client/browser/markdownCallouts'
import { markdownFileHtml } from '@qn/codex-client/browser/markdownFileHtml'
import { addMarkdownSourceLines, scrollToMarkdownLine } from '@qn/codex-client/browser/markdownSourceLines'
import { ContextMenuContent, ContextMenuItem, ContextMenuSeparator } from '../../components/primitives'
import { CodeBlock } from '../../components/CodeBlock'
import { MarkdownTable, MarkdownTaskCheckbox } from '../../components/MarkdownElements'
import { ImageMenuItems, saveImageUrl } from '../../components/ImageMenu'
import { MermaidBlock } from '../../components/MermaidBlock'
import { copyText } from '../../lib/clipboard'
import { cn } from '../../lib/cn'
import { langFromClassName } from '../../lib/highlight'
import { addHeadingIds } from '@qn/codex-client/browser/markdownHeadings'
import { openFile } from '../workspace/openers'
import { basename, parseFileHref } from './fileLinks'
import { createMarkdownLink, qnUrlTransform } from './integrations'
import { CopyLinkTextItem, LinkMenuItems } from './LinkMenu'
import { MarkdownFileImage } from './MarkdownFileImage'
import { MarkdownOutline } from './MarkdownOutline'
import { markdownSelectionLines } from './markdownSourceLines'

const RASTER_IMAGE_URL = /^data:image\/(?:jpeg|png|gif|webp);base64,/i

/** 文档内嵌的位图直接显示，其余地址沿用应用的链接白名单。 */
function previewUrlTransform(value: string, key: string): string {
  return key === 'src' && RASTER_IMAGE_URL.test(value) ? value : qnUrlTransform(value)
}

/** 单独传递读取版本：放进 components 的依赖会让整篇预览重新挂载。 */
const RevisionContext = createContext<number | undefined>(undefined)

/** 取代码块原文。行引用插件可能给文字包一层 span；HTML 写的 pre 里还有其他标签时返回 null，按原结构显示。 */
function codeBlockText(code: ExtraProps['node']): string | null {
  if (!code || code.children.length > 1) return null
  const child = code.children[0]
  const text = child?.type === 'element' && child.tagName === 'span' ? child.children[0] : child
  if (!text) return ''
  return text.type === 'text' ? text.value : null
}

function jumpToHeading(preview: HTMLDivElement | null, href: string): void {
  let id = href.slice(1)
  try { id = decodeURIComponent(id) } catch { /* 保留原锚点，允许按字面匹配。 */ }
  if (!id) {
    preview?.scrollTo({ top: 0 })
    return
  }
  focusHeading(preview, id)
}

function focusHeading(preview: HTMLDivElement | null, id: string): void {
  const destination = Array.from(preview?.querySelectorAll<HTMLElement>('[id]') ?? [])
    .find((element) => element.id === id)
  destination?.scrollIntoView({ block: 'start' })
  destination?.focus({ preventScroll: true })
}

export function MarkdownPreview({ content, targetId, cwd, revision, line, locationRequestId, referencePath, onAddReference, onViewSource }: {
  content: string
  targetId: string
  cwd: string
  revision?: number
  line?: number
  locationRequestId?: string
  referencePath?: string
  onAddReference: (reference: string) => boolean
  onViewSource: () => void
}) {
  const preview = useRef<HTMLDivElement>(null)
  const [menu, setMenu] = useState({ selection: '', href: '', label: '', reference: '', image: null as { src: string; label: string; path?: string } | null })
  const addedToChat = useRef(false)
  const located = useRef<string | number>(undefined)
  useLayoutEffect(() => {
    const request = locationRequestId ?? line
    if (line && located.current !== request && scrollToMarkdownLine(preview.current, line)) located.current = request
  }, [content, line, locationRequestId])
  const components = useMemo<Components>(() => {
    const FileLink = createMarkdownLink(() => ({ targetId, cwd }), { withMenu: false })
    return {
      pre: ({ node, className, ...props }) => {
        const code = node?.children[0]
        const text = code?.type === 'element' && code.tagName === 'code' ? codeBlockText(code) : null
        if (code?.type !== 'element' || text === null) {
          return <pre {...props} className={cn('qn-pre qn-scroll my-3 rounded-lg bg-qn-code', className)} />
        }
        const lang = langFromClassName(String(code.properties.className ?? ''))
        // 外层保留 pre 的源码位置，供选区引用和按行定位。
        return <div data-qn-source-start={node?.position?.start.line} data-qn-source-end={node?.position?.end.line}>
          {lang === 'mermaid' ? <MermaidBlock code={text} /> : <CodeBlock code={text} lang={lang} />}
        </div>
      },
      code: ({ node: _node, className, ...props }) => <code {...props} className={cn('qn-inline-code', className)} />,
      table: MarkdownTable,
      input: MarkdownTaskCheckbox,
      a: ({ href, node, className, title, ...props }) => {
        if (!href?.startsWith('#')) return <FileLink {...props} href={href} node={node} className={className} title={title} />
        return <a {...props} href={href} className={cn('text-qn-accent underline-offset-2 hover:underline', className)}
          data-qn-tip={title}
          onClick={(event) => {
            event.preventDefault()
            jumpToHeading(preview.current, href)
          }}
        />
      },
      img: ({ node: _node, ...props }) => <MarkdownFileImage {...props} targetId={targetId} cwd={cwd} revision={useContext(RevisionContext)} />,
    }
  }, [targetId, cwd])
  const source = useMemo(() => markCallouts(fenceFrontMatter(content)), [content])
  const web = isWebLink(menu.href)
  const location = parseFileHref(menu.href, cwd)
  return (
    <div className="@container group/markdown relative flex min-h-0 flex-1">
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>
        <div ref={preview} tabIndex={0} role="region" aria-label={t('Markdown 预览')}
          onContextMenuCapture={(event) => {
            addedToChat.current = false
            const selection = window.getSelection()
            const withinPreview = selection && !selection.isCollapsed &&
              event.currentTarget.contains(selection.anchorNode) && event.currentTarget.contains(selection.focusNode)
            const link = event.target instanceof Element ? event.target.closest('a[href]') : null
            const image = event.target instanceof HTMLImageElement ? event.target : null
            const lines = withinPreview && referencePath ? markdownSelectionLines(selection.getRangeAt(0)) : null
            const reference = lines
              ? `${referencePath}#L${lines.start}${lines.start === lines.end ? '' : `-L${lines.end}`}`
              : ''
            setMenu({
              selection: withinPreview ? selection.toString() : '',
              href: link?.getAttribute('href') ?? '',
              label: link?.textContent?.trim() ?? '',
              reference,
              // 外站图片受跨域限制，无法复制或直接另存。
              image: image?.src.startsWith('data:')
                ? { src: image.src, label: image.alt || t('图片'), path: image.dataset.qnImagePath }
                : null,
            })
          }}
          className="qn-scroll qn-markdown qn-file-preview min-w-0 flex-1 overflow-auto wrap-anywhere px-4 py-3 group-has-[[data-qn-outline]]/markdown:pr-11 @2xl:group-has-[[data-qn-outline-open]]/markdown:pr-4 font-(family-name:--qn-file-preview-font-family) text-[length:var(--qn-editor-font-size,13px)] leading-[1.8] text-qn-text">
          <RevisionContext.Provider value={revision}>
          <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[markdownCallouts, markdownFileHtml, addHeadingIds, [addMarkdownSourceLines, { wrapText: true }]]}
            urlTransform={previewUrlTransform} components={components}>
            {source}
          </ReactMarkdown>
          </RevisionContext.Provider>
        </div>
      </ContextMenu.Trigger>
      <ContextMenuContent aria-label={t('Markdown 预览操作')} onCloseAutoFocus={(event) => {
        if (addedToChat.current) event.preventDefault()
      }}>
        {menu.image && <>
          <ImageMenuItems {...menu.image} onSave={menu.image.path
            ? () => saveImageUrl(menu.image!.src, basename(menu.image!.path!)) : undefined} />
          <ContextMenuSeparator />
        </>}
        <ContextMenuItem icon={<MessageSquarePlus size={14} />} disabled={!menu.reference} onSelect={() => {
          if (menu.reference) addedToChat.current = onAddReference(menu.reference)
        }}>{t('添加到对话')}</ContextMenuItem>
        <ContextMenuItem disabled={!menu.selection} onSelect={() => void copyText(menu.selection)}>{t('复制选中文字')}</ContextMenuItem>
        {web && <LinkMenuItems link={{ kind: 'web', href: menu.href }} label={menu.label} />}
        {location && <LinkMenuItems link={{ kind: 'file', targetId, path: location.path, open: () => openFile({ targetId, ...location }) }} />}
        {menu.href.startsWith('#') && <ContextMenuItem icon={<ArrowDownToLine size={14} />} onSelect={() => {
          jumpToHeading(preview.current, menu.href)
        }}>{t('跳转到标题')}</ContextMenuItem>}
        {menu.href && !web && <>
          <ContextMenuItem onSelect={() => void copyText(menu.href)}>{t('复制链接地址')}</ContextMenuItem>
          <CopyLinkTextItem label={menu.label} />
        </>}
        <ContextMenuItem onSelect={() => void copyText(content)}>{t('复制 Markdown 源码')}</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={onViewSource}>{t('查看源码')}</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu.Root>
    <MarkdownOutline preview={preview} content={content} onSelect={(id) => focusHeading(preview.current, id)} />
    </div>
  )
}
