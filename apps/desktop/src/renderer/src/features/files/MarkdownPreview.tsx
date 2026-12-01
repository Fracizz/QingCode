import { useMemo, useRef, useState } from 'react'
import { ContextMenu } from 'radix-ui'
import { MessageSquarePlus } from 'lucide-react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { t } from '@qn/codex-client'
import { ContextMenuContent, ContextMenuItem, ContextMenuSeparator } from '../../components/primitives'
import { copyText } from '../../lib/clipboard'
import { cn } from '../../lib/cn'
import { addHeadingIds } from '../../lib/markdownHeadings'
import { createMarkdownLink, qnUrlTransform } from './integrations'
import { addMarkdownSourceLines, markdownSelectionLines } from './markdownSourceLines'

export function MarkdownPreview({ content, targetId, cwd, referencePath, onAddReference, onViewSource }: {
  content: string
  targetId: string
  cwd: string
  referencePath?: string
  onAddReference: (reference: string) => boolean
  onViewSource: () => void
}) {
  const preview = useRef<HTMLDivElement>(null)
  const [menu, setMenu] = useState({ selection: '', href: '', reference: '' })
  const addedToChat = useRef(false)
  const components = useMemo<Components>(() => {
    const FileLink = createMarkdownLink(() => ({ targetId, cwd }))
    return {
      a: ({ href, node, className, title, ...props }) => {
        if (!href?.startsWith('#')) return <FileLink {...props} href={href} node={node} className={className} title={title} />
        return <a {...props} href={href} className={cn('text-qn-accent underline-offset-2 hover:underline', className)}
          data-qn-tip={title}
          onClick={(event) => {
            event.preventDefault()
            let id = href.slice(1)
            try { id = decodeURIComponent(id) } catch { /* 保留原锚点，允许按字面匹配。 */ }
            if (!id) {
              preview.current?.scrollTo({ top: 0 })
              return
            }
            const destination = Array.from(preview.current?.querySelectorAll<HTMLElement>('[id]') ?? [])
              .find((element) => element.id === id)
            destination?.scrollIntoView({ block: 'start' })
            destination?.focus({ preventScroll: true })
          }}
        />
      },
      img: ({ node: _node, title, ...props }) => <img {...props} data-qn-tip={title} />,
    }
  }, [targetId, cwd])
  return (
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
            setMenu({ selection: withinPreview ? selection.toString() : '', href: link?.getAttribute('href') ?? '', reference })
          }}
          className="qn-scroll qn-markdown qn-file-preview min-h-0 flex-1 overflow-auto px-4 py-3 font-(family-name:--qn-file-preview-font-family) text-[length:var(--qn-editor-font-size,13px)] leading-[1.8] text-qn-text">
          <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[addHeadingIds, addMarkdownSourceLines]} urlTransform={qnUrlTransform} components={components}>
            {content}
          </ReactMarkdown>
        </div>
      </ContextMenu.Trigger>
      <ContextMenuContent aria-label={t('Markdown 预览操作')} onCloseAutoFocus={(event) => {
        if (addedToChat.current) event.preventDefault()
      }}>
        <ContextMenuItem icon={<MessageSquarePlus size={14} />} disabled={!menu.reference} onSelect={() => {
          if (menu.reference) addedToChat.current = onAddReference(menu.reference)
        }}>{t('添加到对话')}</ContextMenuItem>
        <ContextMenuItem disabled={!menu.selection} onSelect={() => void copyText(menu.selection)}>{t('复制选中文字')}</ContextMenuItem>
        {menu.href && <ContextMenuItem onSelect={() => void copyText(menu.href)}>{t('复制链接地址')}</ContextMenuItem>}
        <ContextMenuItem onSelect={() => void copyText(content)}>{t('复制 Markdown 源码')}</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={onViewSource}>{t('查看源码')}</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu.Root>
  )
}
