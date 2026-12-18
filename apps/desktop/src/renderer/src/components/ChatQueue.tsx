import { t } from '@qn/codex-client'
import { GripVertical, ListEnd, ListOrdered } from 'lucide-react'
import { Children, createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { moveId, type ListPlacement } from '../lib/listOrder'
import { useSidebarSort, type SidebarSortProps } from './shell/useSidebarSort'

export type ChatQueueSort = {
  /** 与列表行一一对应；正在发送的行固定不动，其他行也不能越过它。 */
  rows: readonly { id: string; fixed?: boolean }[]
  disabled?: boolean
  onMove: (id: string, anchorId: string, placement: ListPlacement) => void | Promise<unknown>
}

const QueueSortContext = createContext<((id: string) => SidebarSortProps | undefined) | null>(null)

function useQueueSort(sort: ChatQueueSort, children: ReactNode) {
  const list = useRef<HTMLUListElement>(null)
  const focusIndex = useRef<number | null>(null)
  const ids = sort.rows.map(({ id }) => id)
  const layout = JSON.stringify(ids)
  // 目标或电脑确认新顺序前先按落点显示，避免松手后弹回原位再跳过去。
  const [pending, setPending] = useState<{ layout: string; order: string[] } | null>(null)
  const order = pending?.layout === layout ? pending.order : null
  let group = 0
  const rows = sort.disabled || order ? [] : sort.rows.map(({ id, fixed }) => {
    if (!fixed) return { id, group }
    group += 2
    return { id, group: group - 1 }
  })
  const { handle } = useSidebarSort(rows, (id, anchorId, placement) => {
    const next = moveId(ids, id, anchorId, placement)
    if (next === ids) return
    if (list.current?.contains(document.activeElement)) focusIndex.current = next.indexOf(id)
    const result = sort.onMove(id, anchorId, placement)
    if (!result) return
    const entry = { layout, order: next }
    setPending(entry)
    const settle = () => setPending((current) => current === entry ? null : current)
    void result.then(settle, settle)
  }, { contained: true })
  // 终端队列按版本重建各行，键盘排序后把焦点还给移动的那一行。
  useLayoutEffect(() => {
    const index = focusIndex.current
    if (index === null || order) return
    focusIndex.current = null
    if (document.activeElement === document.body) {
      list.current?.children[index]?.querySelector<HTMLElement>('[data-queue-grip]')?.focus()
    }
  }, [layout, order])
  const items = Children.toArray(children)
  return {
    list,
    items: order ? order.map((id) => items[ids.indexOf(id)]) : items,
    handle: ids.length > 1 ? (id: string) => rows.length ? handle(ids.indexOf(id)) : undefined : null,
  }
}

function QueueGrip({ id, mobile }: { id: string; mobile?: boolean }) {
  const handle = useContext(QueueSortContext)
  if (!handle) return null
  const props = handle(id)
  return (
    <button type="button" data-queue-grip aria-label={t('拖动调整排队顺序')} aria-disabled={!props}
      aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown" data-qn-tip={mobile ? undefined : t('拖动排序，或聚焦拖柄后按 Alt+↑/↓')}
      className={mobile ? 'qn-queue-grip' : '-ml-1 inline-flex h-6 w-4 shrink-0 touch-none items-center justify-center rounded-sm text-qn-muted outline-none hover:text-qn-text focus-visible:ring-1 focus-visible:ring-qn-outline-hover aria-disabled:opacity-40'}
      {...props}>
      <GripVertical size={mobile ? 16 : 13} aria-hidden />
    </button>
  )
}

export function ChatQueueCard({ count, mobile, widthClass = '', paused, status, beforeList, sort, children }: {
  count: number
  sort: ChatQueueSort
  mobile?: boolean
  widthClass?: string
  paused?: boolean
  status?: ReactNode
  beforeList?: ReactNode
  children: ReactNode
}) {
  const { list, items, handle } = useQueueSort(sort, children)
  const rows = <QueueSortContext.Provider value={handle}>{items}</QueueSortContext.Provider>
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
        <ul ref={list} className="qn-scroll qn-queue-list" aria-label={t('待发送的消息')}>{rows}</ul>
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
      <ul ref={list} className="qn-scroll max-h-32 divide-y divide-qn-card-divider overflow-y-auto overscroll-contain border-t border-qn-card-divider">
        {rows}
      </ul>
    </section>
  )
}

export function ChatQueueRow({ sortId, mobile, editing, leading, actions, children, footer }: {
  sortId: string
  mobile?: boolean
  editing?: boolean
  leading?: ReactNode
  actions: ReactNode
  children: ReactNode
  footer?: ReactNode
}) {
  return mobile ? (
    <li data-sort-row={sortId} className={footer ? 'qn-queue-item flex-wrap' : 'qn-queue-item'}>
      <QueueGrip id={sortId} mobile />
      {leading}{children}
      <div className="flex shrink-0 items-center gap-0.5">{actions}</div>
      {footer && <div className="w-full text-xs">{footer}</div>}
    </li>
  ) : (
    <li data-sort-row={sortId} aria-current={editing || undefined} className="data-dragging:bg-qn-elevated!">
      <div className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-0.5 px-0.5 py-1">
        <QueueGrip id={sortId} />
        {leading}
        <div className="min-w-0 flex-[1_1_8rem]">{children}</div>
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-x-1 gap-y-0.5">{actions}</div>
      </div>
      {footer}
    </li>
  )
}

export const chatQueueActionClass = 'qn-press inline-flex min-h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-ui-xs text-qn-text outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-qn-outline-hover disabled:opacity-40 aria-disabled:text-qn-muted'
