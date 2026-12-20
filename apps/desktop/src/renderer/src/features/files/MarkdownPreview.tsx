import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ContextMenu } from 'radix-ui'
import { ArrowDownToLine, MessageSquarePlus } from 'lucide-react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { isWebLink, t } from '@qn/codex-client'
import { addMarkdownSourceLines, scrollToMarkdownLine } from '@qn/codex-client/browser/markdownSourceLines'
import { ContextMenuContent, ContextMenuItem, ContextMenuSeparator } from '../../components/primitives'
import { MermaidBlock } from '../../components/MermaidBlock'
import { copyText } from '../../lib/clipboard'
import { cn } from '../../lib/cn'
import { addHeadingIds } from '@qn/codex-client/browser/markdownHeadings'
import { openFile } from '../workspace/openers'
import { parseFileHref } from './fileLinks'
import { createMarkdownLink, qnUrlTransform } from './integrations'
import { CopyLinkTextItem, LinkMenuItems } from './LinkMenu'
import { MarkdownFileImage } from './MarkdownFileImage'
import { MarkdownOutline } from './MarkdownOutline'
import { markdownSelectionLines } from './markdownSourceLines'

/** 单独传递读取版本：放进 components 的依赖会让整篇预览重新挂载。 */
const RevisionContext = createContext<number | undefined>(undefined)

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
  const [menu, setMenu] = useState({ selection: '', href: '', label: '', reference: '' })
  const addedToChat = useRef(false)
  const located = useRef<string | number>(undefined)
  useLayoutEffect(() => {
    const request = locationRequestId ?? line
    if (line && located.current !== request && scrollToMarkdownLine(preview.current, line)) located.current = request
  }, [content, line, locationRequestId])
  const components = useMemo<Components>(() => {
    const FileLink = createMarkdownLink(() => ({ targetId, cwd }), { withMenu: false })
    return {
      pre: ({ node, ...props }) => {
        const code = node?.children[0]
        // 行引用插件给文字包了一层 span，保留 pre 的源码位置供选区引用。
        if (code?.type === 'element' && code.tagName === 'code' &&
          String(code.properties.className).toLowerCase() === 'language-mermaid') {
          const span = code.children[0]
          const text = span?.type === 'element' ? span.children[0] : span
          if (text?.type === 'text') return <div data-qn-source-start={node?.position?.start.line} data-qn-source-end={node?.position?.end.line}>
            <MermaidBlock code={text.value} />
          </div>
        }
        return <pre {...props} />
      },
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
  const web = isWebLink(menu.href)
  const location = parseFileHref(menu.href, cwd)
  return (
    <div className="@container group/markdown relative flex min-h-0 flex-1">
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>
        <div ref={preview} tabIndex={0}
          onContextMenuCapture={(event) => {
            addedToChat.current = false
            const selection = window.getSelection()
            const withinPreview = selection && !selection.isCollapsed &&
              event.currentTarget.contains(selection.anchorNode) && event.currentTarget.contains(selection.focusNode)
            const link = event.target instanceof Element ? event.target.closest('a[href]') : null
            const lines = withinPreview && referencePath ? markdownSelectionLines(selection.getRangeAt(0)) : null
            const reference = lines
              ? `${referencePath}#L${lines.start}${lines.start === lines.end ? '' : `-L${lines.end}`}`
              : ''
            setMenu({
              selection: withinPreview ? selection.toString() : '',
              href: link?.getAttribute('href') ?? '',
              label: link?.textContent?.trim() ?? '',
              reference,
            })
          }}
          className="qn-scroll qn-markdown qn-file-preview min-w-0 flex-1 overflow-auto px-4 py-3 group-has-[[data-qn-outline]]/markdown:pr-11 @2xl:group-has-[[data-qn-outline-open]]/markdown:pr-4 font-(family-name:--qn-file-preview-font-family) text-[length:var(--qn-editor-font-size,13px)] leading-[1.8] text-qn-text">
          <RevisionContext.Provider value={revision}>
          <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[addHeadingIds, [addMarkdownSourceLines, { wrapText: true }]]}
            urlTransform={qnUrlTransform} components={components}>
            {content}
          </ReactMarkdown>
          </RevisionContext.Provider>
        </div>
      </ContextMenu.Trigger>
      <ContextMenuContent aria-label={t('Markdown 预览操作')} onCloseAutoFocus={(event) => {
        if (addedToChat.current) event.preventDefault()
      }}>
        <ContextMenuItem icon={<MessageSquarePlus size={14} />} disabled={!menu.reference} onSelect={() => {
          if (menu.reference) addedToChat.current = onAddReference(menu.reference)
        }}>{t('添加到对话')}</ContextMenuItem>
        <ContextMenuItem disabled={!menu.selection} onSelect={() => void copyText(menu.selection)}>{t('复制选中文字')}</ContextMenuItem>
        {web && <LinkMenuItems link={{ kind: 'web', href: menu.href }} label={menu.label} />}
        {location && <LinkMenuItems link={{ kind: 'file', path: location.path, open: () => openFile({ targetId, ...location }) }} />}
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
