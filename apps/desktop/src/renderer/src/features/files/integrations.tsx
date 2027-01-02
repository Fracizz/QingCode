import { Fragment, useMemo, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import { defaultUrlTransform } from 'react-markdown'
import { FileText, GitCompareArrows } from 'lucide-react'
import type { AgentKind } from '@qn/protocol'
import { isHtmlPath, isWebLink, t, type FileLocation } from '@qn/codex-client'
import { openDiff, openFile } from '../workspace/openers'
import { cn } from '../../lib/cn'
import { findPathsInText, parseFileHref } from './fileLinks'
import { LinkMenu, WebLink } from './LinkMenu'

/** agent 用来判断补丁里的行号是否可靠：Codex 报告的都来自真实文件。 */
export type LinkContext = { targetId: string; cwd: string; agent?: AgentKind; threadId?: string }

/**
 * react-markdown 默认会清空 file: 与盘符路径的 href；只放行这两种本地形式，
 * 其余仍走默认白名单（拦住 javascript:/data: 等）。
 */
export function qnUrlTransform(value: string): string {
  const safe = defaultUrlTransform(value)
  if (safe) return safe
  if (/^file:/i.test(value) || /^[A-Za-z]:[\\/]/.test(value)) return value
  return ''
}

type AnchorProps = ComponentPropsWithoutRef<'a'> & { node?: unknown }

function openLinkedFile(targetId: string, location: FileLocation, previewHtml = true): void {
  const preview = previewHtml && isHtmlPath(location.path)
  openFile({ targetId, ...location, searchWorktrees: true, ...(preview ? { preview } : {}) })
}

/** 传给 ReactMarkdown 的 components.a；预览可把链接操作合并到自己的菜单里。 */
export function createMarkdownLink(getContext: () => LinkContext | null, { withMenu = true, previewHtml = false } = {}) {
  return function MarkdownFileLink({ href, children, className, onClick, title, node: _node, ...rest }: AnchorProps) {
    const anchorClass = cn('text-qn-accent underline-offset-2 hover:underline', className)
    const context = getContext()
    if (href && isWebLink(href)) {
      const tip = title && title !== href ? `${title}\n${href}` : href
      return <WebLink {...rest} href={href} className={anchorClass} data-qn-tip={tip}
        onClick={onClick} withMenu={withMenu} previewContext={context}>{children}</WebLink>
    }
    const location = context ? parseFileHref(href ?? '', context.cwd) : null
    const open = context && location ? () => openLinkedFile(context.targetId, location, previewHtml) : undefined
    const anchor = (
      <a
        {...rest}
        href={href || undefined}
        target="_blank"
        rel="noreferrer"
        className={anchorClass}
        data-qn-tip={location ? t('打开文件 {path}', { path: location.path }) : title}
        onClick={(event) => {
          onClick?.(event)
          if (event.defaultPrevented || !open) return
          event.preventDefault()
          open()
        }}
      >
        {children}
      </a>
    )
    return withMenu && context && location && open
      ? <LinkMenu link={{ kind: 'file', targetId: context.targetId, path: location.path, open, reference: location.line ? href : undefined }}>{anchor}</LinkMenu>
      : anchor
  }
}

/** 行内代码 / 命令输出：把路径片段渲染为可点击按钮。 */
export function PathText({
  text,
  targetId,
  cwd,
  className,
}: {
  text: string
  targetId: string
  cwd: string
  className?: string
}) {
  const matches = useMemo(() => findPathsInText(text), [text])

  const parts: ReactNode[] = []
  let cursor = 0
  for (const match of matches) {
    if (match.start < cursor || match.end > text.length) continue
    if (match.start > cursor) {
      parts.push(<Fragment key={`t-${cursor}`}>{text.slice(cursor, match.start)}</Fragment>)
    }
    const path = (parseFileHref(match.raw, cwd) ?? parseFileHref(match.path, cwd))?.path ?? match.path
    const open = () => openLinkedFile(targetId, { path, line: match.line, column: match.column })
    parts.push(
      <LinkMenu key={`p-${match.start}-${match.end}`} link={{ kind: 'file', targetId, path, open, reference: match.line ? match.raw : undefined }}>
        {/* 行内代码已有底色，路径再常驻下划线会显得过重；颜色标明可点，悬停再出下划线。 */}
        {/* button 总按行内块排版，长路径会整块换行并居中；用 span 才能随正文逐行断开。 */}
        <span role="button" tabIndex={0}
          data-qn-tip={t('打开文件 {path}', { path: `${match.path}${match.line ? `:${match.line}` : ''}` })}
          className="rounded-sm text-qn-accent decoration-dotted underline-offset-2 hover:bg-qn-accent/10 hover:underline"
          onClick={(event) => {
            event.stopPropagation()
            // 拖选路径文字后松开鼠标也会触发 click，此时只保留选区。
            if (window.getSelection()?.toString()) return
            open()
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            event.stopPropagation()
            open()
          }}
        >
          {text.slice(match.start, match.end)}
        </span>
      </LinkMenu>,
    )
    cursor = match.end
  }
  if (cursor < text.length) parts.push(<Fragment key={`t-${cursor}`}>{text.slice(cursor)}</Fragment>)

  return <span className={cn('whitespace-pre-wrap break-words', className)}>{parts}</span>
}

/** 文件改动卡片上的小按钮；无 cwd 时无法取 git diff，只显示打开。 */
export function FileChangeActions({
  targetId,
  cwd,
  path,
  diff,
  className,
}: {
  targetId: string
  cwd?: string
  path: string
  diff?: string
  className?: string
}) {
  const location = cwd ? parseFileHref(path, cwd) : null
  const absolute = location?.path ?? path
  const button =
    'inline-flex items-center gap-1 rounded-md bg-qn-inset px-1.5 py-0.5 text-ui-xs text-qn-muted hover:bg-qn-hover hover:text-qn-text'
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1', className)} onClick={(event) => event.stopPropagation()}>
      <button type="button" className={button} onClick={() => openFile({ targetId, path: absolute })}>
        <FileText size={12} />
        {t('打开文件')}
      </button>
      {cwd && (
        <button
          type="button"
          className={button}
          onClick={() => openDiff({ targetId, cwd, path: absolute, mode: 'worktree', diff })}
        >
          <GitCompareArrows size={12} />
          {t('与 HEAD 对比')}
        </button>
      )}
    </span>
  )
}
