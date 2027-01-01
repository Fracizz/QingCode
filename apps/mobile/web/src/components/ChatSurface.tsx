import { t } from '@qn/codex-client'
import type { CSSProperties, ReactNode, Ref } from 'react'
import { Button, Header } from './ui'

export function ChatHeader({ title, project, host, agent, status, statusTone, switchSession, viewSwitch, actions }: {
  title: string
  project?: string
  /** Computer or remote host, shown when the user has more than one. */
  host?: string
  agent: string
  status?: string | null
  /** 运行中、需要处理和失败用颜色标出，其余状态沿用副标题的次要色。 */
  statusTone?: 'accent' | 'warn' | 'danger'
  switchSession?: { label?: string; open: boolean; disabled?: boolean; onClick(): void }
  viewSwitch?: ReactNode
  actions?: ReactNode
}) {
  return <Header className="qn-chat-header" title={title}
    icon={switchSession && <Button variant="ghost" className="qn-header-icon qn-header-island size-[44px] shrink-0"
      onClick={switchSession.onClick} disabled={switchSession.disabled} aria-label={switchSession.label ?? t('切换对话')}
      title={switchSession.label ?? t('切换对话')} aria-haspopup="dialog" aria-expanded={switchSession.open}>
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
        <path d="M4 8h16M4 16h10" />
      </svg>
    </Button>}
    subtitle={<span className="flex min-w-0 items-center gap-1">
      {status && <span className="shrink-0"><span className="qn-chat-status" data-tone={statusTone}>{status}</span> ·</span>}
      {project && <span className="min-w-0 truncate">{project}</span>}
      {/* The project gives way first. A clipped computer name would not tell two computers apart. */}
      {host && <span className="max-w-[9em] shrink-0 truncate">{project ? '· ' : ''}{host}</span>}
      <span className="shrink-0">{project || host ? '· ' : ''}{agent}</span>
    </span>}
    right={<>{viewSwitch}{actions && <div className="qn-header-island">{actions}</div>}</>} />
}

/** 队列与输入框和消息区是同级区域，输入框的浮层可以越过队列。 */
export function ChatSurface({ surfaceRef, font, reading, status, queue, notices, questions, composer, inert, covered, className }: {
  surfaceRef?: Ref<HTMLDivElement>
  font: number
  reading: ReactNode
  /** 运行状态条。 */
  status?: ReactNode
  queue: ReactNode
  notices?: ReactNode
  questions?: ReactNode
  composer: ReactNode
  inert?: boolean
  covered?: boolean
  className?: string
}) {
  return <div ref={surfaceRef} className={className ? `qn-chat-surface ${className}` : 'qn-chat-surface'} data-chat-find-scope="" inert={inert}
    data-covered={covered ? '' : undefined} style={{ '--chat-font': `${font}px` } as CSSProperties}>
    {reading}
    {status}
    {queue}
    {notices && <div className="qn-chat-notices qn-scroll">{notices}</div>}
    {questions}
    {composer}
  </div>
}
