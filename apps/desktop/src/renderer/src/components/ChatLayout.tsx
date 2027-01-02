import { FolderGit2, MessagesSquare } from 'lucide-react'
import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { cn } from '../lib/cn'
import { composerUnderlap } from '../lib/glass'
import { PANEL_HEADER_CLASS } from '../lib/layout'

export const CHAT_SURFACE_CLASS = 'qn-main-pane relative flex min-h-0 min-w-0 flex-1 flex-col bg-qn-bg [container-type:size]'
export const CHAT_TITLE_CLASS = 'min-w-0 max-w-[min(50%,40rem)]'

export function ChatMainHeaderFrame({ project, children, terminal }: {
  project?: { name: string; path: string }
  children: ReactNode
  terminal?: boolean
}) {
  return <div data-terminal-chat-header={terminal ? '' : undefined}
    className={cn(PANEL_HEADER_CLASS, 'qn-chat-header qn-toolbar relative flex shrink-0 items-center gap-2 px-4 text-ui-md @max-[28rem]:gap-1 @max-[28rem]:px-2')}>
    {project && <span className="flex max-w-[min(25%,16rem)] shrink-0 items-center gap-1 text-ui text-qn-muted"
      data-qn-tip={`${project.name}\n${project.path}`}>
      <FolderGit2 size={14} className="shrink-0" aria-hidden />
      <span className="truncate @max-[32rem]:sr-only">{project.name}</span>
    </span>}
    {children}
  </div>
}

export function ChatHeaderTools({ children }: { children: ReactNode }) {
  return <div className="qn-toolbar qn-chat-tools flex shrink-0 items-center gap-0.5">{children}</div>
}

export function ChatSideHeader({ title, subtitle, tools }: { title: string; subtitle: ReactNode; tools: ReactNode }) {
  return <header className={cn(PANEL_HEADER_CLASS, 'flex shrink-0 items-center gap-2 px-4 @max-[28rem]:gap-1 @max-[28rem]:px-2')}>
    <MessagesSquare size={16} strokeWidth={1.75} className="shrink-0 text-qn-muted" aria-hidden />
    <div className="min-w-0 flex-1 leading-4">
      <h2 className="truncate text-ui-md font-medium text-qn-text" data-qn-tip={title} data-qn-tip-align="start">{title}</h2>
      <div className="flex min-w-0 items-center gap-1.5 text-ui-xs text-qn-muted">{subtitle}</div>
    </div>
    <ChatHeaderTools>{tools}</ChatHeaderTools>
  </header>
}

/** 玻璃材质下正文从输入框后面滚过，把可伸入的高度写到对话容器，由 glass.css 决定是否使用。 */
function useComposerUnderlap() {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const area = ref.current
    const chat = area?.parentElement
    if (!area || !chat || typeof ResizeObserver === 'undefined') return
    let last = ''
    const observer = new ResizeObserver(() => {
      const surface = area.querySelector('.qn-composer-surface')
      const value = `${surface ? composerUnderlap(area.getBoundingClientRect(), surface.getBoundingClientRect()) : 0}px`
      if (value !== last) chat.style.setProperty('--qn-composer-under', last = value)
    })
    observer.observe(area)
    return () => {
      observer.disconnect()
      chat.style.removeProperty('--qn-composer-under')
    }
  }, [])
  return ref
}

/** 待发队列和提示可滚动，输入框及其向上展开的菜单保留在独立区域。 */
export function ChatInputArea({ children, composer, questions, inert }: {
  children: ReactNode
  questions?: ReactNode
  composer: ReactNode
  inert?: boolean
}) {
  const ref = useComposerUnderlap()
  return <div ref={ref} className="qn-chat-input flex min-h-0 flex-col" data-chat-input-area="">
    <div className="qn-scroll min-h-0 max-h-[25cqh] overflow-x-hidden overflow-y-auto overscroll-contain empty:hidden" inert={inert}>
      {children}
    </div>
    {questions}
    {composer}
  </div>
}
