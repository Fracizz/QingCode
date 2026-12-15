import { t } from '@qn/codex-client'
import { ListEnd, ListOrdered } from 'lucide-react'
import type { ReactNode } from 'react'

export function ChatQueueCard({ count, mobile, widthClass = '', paused, status, beforeList, children }: {
  count: number
  mobile?: boolean
  widthClass?: string
  paused?: boolean
  status?: ReactNode
  beforeList?: ReactNode
  children: ReactNode
}) {
  const badge = paused ? <span className={mobile ? 'qn-badge text-qn-warn' : 'rounded-md bg-qn-warn/12 px-1.5 leading-5 text-qn-warn'}>
    {t('已暂停')}
  </span> : status
  if (mobile) return (
    <section className="qn-queue" aria-label={t('发送队列')}>
      <details className="qn-details qn-queue-details" open>
        <summary>
          <ListOrdered size={15} className="mr-1.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate">{count === 1 ? t('1 条消息排队') : t('{count} 条消息排队', { count })}</span>
          {badge}
        </summary>
        {beforeList}
        <ul className="qn-scroll qn-queue-list" aria-label={t('待发送的消息')}>{children}</ul>
      </details>
    </section>
  )
  return (
    <section aria-label={t('发送队列')}
      className={`mx-auto rounded-lg bg-qn-card px-3 pb-0.5 text-ui-sm shadow-(--qn-card-shadow) ${widthClass}`}>
      <div className="flex min-h-7 items-center gap-1.5 py-1 text-ui-xs font-medium text-qn-muted">
        <ListEnd size={14} className="shrink-0" aria-hidden />
        <span>{t('排队消息（{count}）', { count })}</span>
        {badge}
      </div>
      {beforeList}
      <ul className="qn-scroll max-h-32 divide-y divide-qn-card-divider overflow-y-auto overscroll-contain border-t border-qn-card-divider">
        {children}
      </ul>
    </section>
  )
}

export function ChatQueueRow({ mobile, editing, leading, actions, children, footer }: {
  mobile?: boolean
  editing?: boolean
  leading?: ReactNode
  actions: ReactNode
  children: ReactNode
  footer?: ReactNode
}) {
  return mobile ? (
    <li className={footer ? 'qn-queue-item flex-wrap' : 'qn-queue-item'}>
      {leading}{children}
      <div className="flex shrink-0 items-center gap-0.5">{actions}</div>
      {footer && <div className="w-full text-xs">{footer}</div>}
    </li>
  ) : (
    <li aria-current={editing || undefined}>
      <div className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-0.5 px-0.5 py-1">
        {leading}
        <div className="min-w-0 flex-[1_1_8rem]">{children}</div>
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-x-1 gap-y-0.5">{actions}</div>
      </div>
      {footer}
    </li>
  )
}

export const chatQueueActionClass = 'qn-press inline-flex min-h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-ui-xs text-qn-text outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-qn-outline-hover disabled:opacity-40 aria-disabled:text-qn-muted'
