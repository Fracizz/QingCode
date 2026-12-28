import type { ComponentPropsWithRef } from 'react'
import type { LucideIcon } from 'lucide-react'
import { cn } from '../../lib/cn'

/** 侧栏顶部的入口行。badge 是需要用户处理的数量，为 0 时不显示。 */
export function SidebarNavItem({ icon: Icon, label, active = false, badge, className, children, ...props }: ComponentPropsWithRef<'button'> & {
  icon: LucideIcon
  label: string
  /** 主区正在显示这个入口的页面。 */
  active?: boolean
  badge?: { count: number; label: string; tone?: 'warn' | 'danger' }
}) {
  return (
    <button
      type="button"
      aria-current={active ? 'page' : undefined}
      className={cn('group flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2.5 py-0.5 text-left font-(family-name:--qn-sidebar-font-family) text-[length:var(--qn-sidebar-font-size)] leading-tight text-qn-text outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover',
        active ? 'bg-qn-nav-selected font-semibold' : 'hover:bg-qn-hover data-[state=open]:bg-qn-hover', className)}
      {...props}
    >
      <Icon size={16} className={active ? 'text-qn-brand' : 'text-qn-muted'} aria-hidden="true" />
      <span className="flex-1">{label}</span>
      {children}
      {badge && badge.count > 0 && (
        <span
          className={cn('min-w-5 rounded-full px-1.5 text-center font-sans text-[length:var(--qn-sidebar-list-detail-font-size)] font-medium leading-5 tabular-nums',
            badge.tone === 'danger' ? 'bg-qn-danger/15 text-qn-danger' : 'bg-qn-warn/15 text-qn-warn')}
          data-qn-tip={badge.label}
        >
          <span aria-hidden="true">{badge.count > 99 ? '99+' : badge.count}</span>
          <span className="sr-only">{badge.label}</span>
        </span>
      )}
    </button>
  )
}
