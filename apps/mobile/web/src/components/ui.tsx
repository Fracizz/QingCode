import { t, translateMessage } from '@qn/codex-client'
import { Check, ChevronLeft, LoaderCircle, X, type LucideIcon, type LucideProps } from 'lucide-react'
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentPropsWithRef, type MouseEventHandler, type ReactNode, type TouchEvent } from 'react'
import { createPortal } from 'react-dom'
import { agentLabel } from '../agents'
import type { AgentKind } from '../types'
import { actionBarPosition, popupPosition, type PopupAnchor } from '../popup'
import { registerToastHost } from '../toast'
import { registerBackHandler } from '../workspace'

type Tone = 'muted' | 'ok' | 'warn' | 'danger' | 'accent'

const toneClass: Record<Tone, string> = {
  muted: 'text-qn-muted',
  ok: 'text-qn-ok',
  warn: 'text-qn-warn',
  danger: 'text-qn-danger',
  accent: 'text-qn-accent',
}

export function StatusDot({ tone = 'muted', label }: { tone?: Tone; label?: string }) {
  return <span className={`qn-dot ${toneClass[tone]}${tone === 'warn' ? ' animate-pulse motion-reduce:animate-none' : ''}`}
    data-tone={tone} role={label ? 'img' : undefined} title={label} aria-label={label} aria-hidden={!label} />
}

export function Badge({ children, tone = 'muted' }: { children: ReactNode; tone?: Tone }) {
  return <span className={`qn-badge ${toneClass[tone]}`}>{children}</span>
}

export function Button({
  variant = 'default',
  className = '',
  children,
  ...rest
}: ComponentPropsWithRef<'button'> & { variant?: 'default' | 'primary' | 'danger' | 'ghost' }) {
  const variantClass =
    variant === 'primary'
      ? 'qn-button-primary'
      : variant === 'danger'
        ? 'qn-button-danger'
        : variant === 'ghost'
          ? 'qn-button-ghost'
          : ''
  return (
    <button type="button" className={`qn-button ${variantClass} ${className}`} {...rest}>
      {children}
    </button>
  )
}

export function Header({
  title,
  icon,
  subtitle,
  onBack,
  right,
  className,
}: {
  title: string
  icon?: ReactNode
  subtitle?: ReactNode
  onBack?: () => void
  right?: ReactNode
  className?: string
}) {
  return (
    <header className={className ? `qn-header ${className}` : 'qn-header'}>
      {onBack && (
        <Button variant="ghost" className="qn-header-icon" onClick={onBack} aria-label={t('返回')}>
          <ChevronLeft size={22} strokeWidth={1.9} />
        </Button>
      )}
      {icon}
      <div className="min-w-0 flex-1">
        <div className="qn-title">{title}</div>
        {subtitle && <div className="qn-subtitle">{subtitle}</div>}
      </div>
      {right}
    </header>
  )
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`qn-card ${className}`}>{children}</div>
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: ReactNode
}) {
  return (
    <label className="mb-3 block">
      <span className="qn-label">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[11px] text-qn-muted">{hint}</span>}
    </label>
  )
}

// 仅收起当前提示，保留底层错误状态。内容变化或清空后允许再次显示。
export function useNoticeDismissal(message: string | null) {
  const [dismissed, setDismissed] = useState<string | null>(null)
  if (dismissed !== null && dismissed !== message) setDismissed(null)
  return { hidden: dismissed !== null && dismissed === message, dismiss: () => setDismissed(message) }
}

export function NoteClose({ onClose }: { onClose: () => void }) {
  return (
    <button type="button" className="qn-note-close" aria-label={t('关闭提示')} onClick={onClose}>
      <X size={15} aria-hidden />
    </button>
  )
}

export function Note({
  message,
  tone = 'muted',
  onClose,
  actionLabel,
  extraAction,
  onAction,
}: {
  message: string
  tone?: Tone | 'error'
  onClose?: () => void
  actionLabel?: string
  extraAction?: ReactNode
  onAction?: () => void
}) {
  const { hidden, dismiss } = useNoticeDismissal(message)
  if (hidden) return null
  const cls = tone === 'error' ? 'qn-note-error' : tone === 'warn' ? 'qn-note-warn' : ''
  return (
    <div className={`qn-note ${cls} mb-3 flex items-center gap-2`}>
      {/* 提示可能来自电脑端、daemon 或原生层，统一在展示时翻译；已是当前语言的原样返回。 */}
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{translateMessage(message)}</span>
      {extraAction}
      {actionLabel && onAction && (
        <button type="button" className="qn-note-action" onClick={onAction}>
          {actionLabel}
        </button>
      )}
      <NoteClose onClose={onClose ?? dismiss} />
    </div>
  )
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-[40vh] items-center justify-center px-6 text-center text-sm text-qn-muted">
      <div>{children}</div>
    </div>
  )
}

/**
 * 会重排的列表把行内弹窗挂到稳定的容器。行换位时 DOM 节点会被移动，浏览器随即把其中的 dialog 移出顶层，
 * 但保留 open，弹窗就会失去遮罩、被后面的分组和底栏盖住。
 */
export const DetachedDialogs = createContext(false)
// 双栏里的菜单即使移出列表行，也要继承来源栏的宽度和底部位置。
export const DialogHost = createContext<HTMLElement | null>(null)

export function Dialog({
  title,
  subtitle,
  headerActions,
  hideHeader = false,
  children,
  onClose,
  placement = 'bottom',
  dragHandleOnly = false,
  openedByLongPress = false,
  actionBar = false,
  overlay,
  anchor,
  className = '',
  background = false,
}: {
  title: string
  subtitle?: string
  headerActions?: ReactNode
  /** 内容自带标题栏（如全屏终端把标题、切换与关闭合并为一行）时隐藏默认标题栏，title 仍作为弹窗的无障碍名称。 */
  hideHeader?: boolean
  children: ReactNode
  onClose: () => void
  placement?: 'bottom' | 'full'
  /** Shows a compact menu next to this content instead of a sheet. It has no title bar. */
  anchor?: PopupAnchor
  dragHandleOnly?: boolean
  openedByLongPress?: boolean
  /** 单行文字操作条优先放在长按点上方。 */
  actionBar?: boolean
  /** 与浮动面板同层的选区手柄，使用视口坐标。 */
  overlay?: ReactNode
  className?: string
  /** 后台页：保持挂载和原尺寸，但不可见、不可交互，也不占用返回键和提示宿主。 */
  background?: boolean
}) {
  const detached = useContext(DetachedDialogs)
  const host = useContext(DialogHost)
  const ref = useRef<HTMLDialogElement>(null)
  const dragHandle = useRef<HTMLDivElement>(null)
  const waitingForPress = useRef(openedByLongPress)
  const close = useRef(onClose)
  useEffect(() => { close.current = onClose }, [onClose])
  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    if (background) {
      // 非模态打开不会让页面其余部分失效；尺寸不变，内部终端不会因此缩放。
      // 先隐藏再打开，show() 的自动聚焦不会落到不可见的控件上。
      node.dataset.background = ''
      node.show()
      return () => {
        delete node.dataset.background
        node.close()
      }
    }
    // 先让原生弹窗在面板的最终位置完成聚焦，再在同一帧开启入场动画。
    node.showModal()
    // 自动打开时先聚焦弹窗，按 Tab 再进入面板内的控件。
    node.focus({ preventScroll: true })
    node.dataset.entering = ''
    const unregister = registerBackHandler(() => close.current())
    const unregisterToastHost = registerToastHost(node)
    return () => {
      unregister()
      delete node.dataset.entering
      node.close()
      unregisterToastHost()
    }
  }, [background])

  // 拖动手柄只重定位操作条，保持弹层和指针捕获。
  useLayoutEffect(() => {
    const node = ref.current
    if (!node || background || !anchor) return
    const panel = node.querySelector<HTMLElement>(':scope > .qn-dialog-panel')
    const point = anchor.x !== undefined && anchor.y !== undefined ? { x: anchor.x, y: anchor.y } : undefined
    const place = (initial: boolean) => {
      if (!panel || (!anchor.element.isConnected && !actionBar)) return
      const view = node.getBoundingClientRect()
      const inset = getComputedStyle(node)
      const bounds = {
        left: view.left + parseFloat(inset.paddingLeft), top: view.top + parseFloat(inset.paddingTop),
        right: view.right - parseFloat(inset.paddingRight), bottom: view.bottom - parseFloat(inset.paddingBottom),
      }
      const size = { width: panel.offsetWidth, height: panel.offsetHeight }
      const { left, top, origin } = actionBar && point
        ? actionBarPosition(point, size, bounds, anchor.selection)
        : popupPosition(anchor.element.getBoundingClientRect(), size, bounds, initial ? point : undefined)
      panel.style.left = `${left - view.left}px`
      panel.style.top = `${top - view.top}px`
      panel.style.transformOrigin = origin
    }
    place(true)
    // Focus leaves the composer, so the keyboard closes and the content moves under an open menu.
    const follow = () => place(false)
    // 「更多」和「返回」会改变横向浮条宽度，仍以手指位置居中。
    const observer = actionBar && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(follow) : null
    if (panel) observer?.observe(panel)
    window.addEventListener('resize', follow)
    window.visualViewport?.addEventListener('resize', follow)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', follow)
      window.visualViewport?.removeEventListener('resize', follow)
    }
  }, [background, anchor, actionBar])

  // 底部弹层：内容滚到顶时向下拖动跟手，超过 80px 松手关闭，否则回弹。
  const drag = useRef<{ x: number; y: number; dy: number } | null>(null)
  const dismissTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(dismissTimer.current), [])
  const swipe = {
    onTouchStart: (event: TouchEvent<HTMLDivElement>) => {
      if (dismissTimer.current !== undefined || !(event.target instanceof Element) || event.target.closest('dialog') !== ref.current) return
      if (dragHandleOnly && !dragHandle.current?.contains(event.target)) return
      // 有独立下拉刷新的内容区自己处理手势，标题区域仍可下拉收起面板。
      const scroll = event.target.closest('.qn-pull-scroll')
      if (event.currentTarget.contains(scroll)) return
      const touch = event.touches[0]
      drag.current = event.touches.length === 1 && touch && event.currentTarget.scrollTop <= 0
        ? { x: touch.clientX, y: touch.clientY, dy: 0 } : null
      if (!drag.current) event.currentTarget.style.transform = ''
    },
    onTouchMove: (event: TouchEvent<HTMLDivElement>) => {
      const touch = event.touches[0]
      if (!drag.current || !touch) return
      const dy = touch.clientY - drag.current.y
      if (dy <= 0 || Math.abs(touch.clientX - drag.current.x) >= dy || event.touches.length !== 1) {
        drag.current = null
        event.currentTarget.style.transform = ''
        return
      }
      drag.current.dy = dy
      event.currentTarget.style.transition = 'none'
      event.currentTarget.style.transform = `translateY(${dy}px)`
    },
    onTouchEnd: (event: TouchEvent<HTMLDivElement>) => {
      if (!drag.current) return
      const { dy } = drag.current
      drag.current = null
      const panel = event.currentTarget
      panel.style.transition = 'transform var(--qn-motion-medium) var(--qn-ease-sheet)'
      if (dy > 80) {
        panel.style.transform = 'translateY(100%)'
        dismissTimer.current = window.setTimeout(() => {
          dismissTimer.current = undefined
          panel.style.transform = ''
          close.current()
        }, 180)
      } else {
        panel.style.transform = ''
      }
    },
    onTouchCancel: (event: TouchEvent<HTMLDivElement>) => {
      if (!drag.current) return
      drag.current = null
      event.currentTarget.style.transform = ''
    },
  }

  const dialog = (
    <dialog ref={ref} className={`qn-dialog outline-none ${className}`} data-action-bar={actionBar || undefined} data-placement={anchor ? 'popup' : placement} aria-label={title}
      // Chromium 长按松手后可能把合成点击投到刚打开的菜单或遮罩上，等下一次实际按下再接受触摸点击。
      onContextMenu={anchor ? (event) => event.preventDefault() : undefined}
      onPointerDownCapture={openedByLongPress ? () => { waitingForPress.current = false } : undefined}
      onClickCapture={openedByLongPress ? (event) => {
        if (waitingForPress.current && (event.nativeEvent as PointerEvent).pointerType === 'touch') {
          event.preventDefault()
          event.stopPropagation()
        }
      } : undefined}
      // 嵌套弹层（如设置页里的选项面板）取消时只关自己，不冒泡到外层。
      onCancel={(event) => { event.preventDefault(); event.stopPropagation(); onClose() }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}>
      {overlay}
      <div className="qn-dialog-panel" data-drag-handle-only={placement === 'bottom' && dragHandleOnly ? '' : undefined}
        {...(placement === 'bottom' && !anchor ? swipe : {})}>
        {!hideHeader && !anchor && <div className={`mb-3 min-h-11 items-center gap-2 ${headerActions ? 'grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]' : 'flex'}`}>
          {subtitle ? <div className="min-w-0 flex-1">
            <h2 className="qn-title">{title}</h2>
            <p className="qn-subtitle">{subtitle}</p>
          </div> : <h2 className="qn-title flex-1">{title}</h2>}
          {headerActions}
          <Button variant="ghost" className="qn-header-icon justify-self-end" onClick={onClose} aria-label={t('关闭')}>
            <X size={20} />
          </Button>
        </div>}
        {placement === 'full' ? <DialogHost value={null}>{children}</DialogHost> : children}
        {/* The menu closes by tapping outside, which a screen reader cannot do. */}
        {anchor && <button type="button" className="sr-only" onClick={onClose}>{t('关闭')}</button>}
        {placement === 'bottom' && dragHandleOnly && <div ref={dragHandle} className="qn-dialog-drag-handle" aria-hidden />}
      </div>
    </dialog>
  )
  return detached ? createPortal(dialog, host ?? document.body) : dialog
}

export function LoadingIcon({ className = '', ...props }: LucideProps) {
  return <LoaderCircle size={14} strokeWidth={2.5} aria-hidden="true" className={`qn-spin shrink-0 ${className}`} {...props} />
}

// 四角星：四边内凹，旋转 90° 后与自身重合，动画旋转半圈即可无缝循环。与桌面 ThinkingIndicator 同形。
const STAR_PATH = 'M8 1.5C8.6 5.6 10.4 7.4 14.5 8C10.4 8.6 8.6 10.4 8 14.5C7.4 10.4 5.6 8.6 1.5 8C5.6 7.4 7.4 5.6 8 1.5Z'

/** 对话「正在处理」专用的呼吸星芒；其余加载场景继续用 LoadingIcon。 */
export function ThinkingIndicator({ size = 14, className = '' }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" className={`qn-thinking-indicator shrink-0 ${className}`}>
      <path className="qn-thinking-star" d={STAR_PATH} />
      <circle className="qn-thinking-spark" cx="13.5" cy="2.5" r="1.1" />
      <circle className="qn-thinking-spark" cx="2.5" cy="13.5" r="0.9" />
    </svg>
  )
}

/**
 * 新建终端对话从点击到可以输入只显示这一处等待：加载页面、创建终端、等 CLI 就绪各阶段共用同一位置，
 * 转圈按点击时刻续上相位，换层接管时不会看起来像又开始了一次等待。
 */
export function LaunchWait({ text, since, onBack }: { text: string; since: number; onBack?: () => void }) {
  const [delay] = useState(() => `${Math.min(0, since - Date.now())}ms`)
  return (
    <div className="qn-launch-wait">
      {onBack && <Button variant="ghost" className="qn-header-icon qn-launch-wait-back" onClick={onBack} aria-label={t('返回')}>
        <ChevronLeft size={22} strokeWidth={1.9} />
      </Button>}
      <div className="qn-launch-wait-status" role="status" aria-live="polite">
        <LoaderCircle size={20} strokeWidth={2.5} aria-hidden="true" className="qn-spin shrink-0" style={{ animationDelay: delay }} />
        {text}
      </div>
    </div>
  )
}

export function Loading({ text = t('正在加载…') }: { text?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-6 text-center text-sm text-qn-muted" role="status">
      <LoadingIcon size={16} />{text}
    </div>
  )
}

/** 会话所属 Agent 的小标签；用中性文字而非厂商 Logo（docs/agent-adapters.md §5）。 */
export function AgentTag({ agent }: { agent: AgentKind }) {
  const cls = agent === 'claude' ? 'qn-agent-tag-claude' : agent === 'pi' ? 'qn-agent-tag-pi' : ''
  return <span className={`qn-agent-tag ${cls}`}>{agentLabel(agent)}</span>
}

/** 底部弹层里的菜单行，整行可点。 */
export function SheetAction({ icon: Icon, children, hint, selected, onClick, danger = false, disabled, className = '' }: {
  /** One line on what the action does. */
  hint?: string
  /** Marks the current choice. Leave it out for plain actions. */
  selected?: boolean
  icon: LucideIcon; children: ReactNode; onClick: MouseEventHandler<HTMLButtonElement>; danger?: boolean; disabled?: boolean; className?: string
}) {
  return (
    <button type="button" className={`qn-sheet-action${danger ? ' qn-sheet-action-danger' : ''} ${className}`} disabled={disabled} aria-pressed={selected} onClick={onClick}>
      <span className="qn-sheet-action-icon"><Icon size={18} strokeWidth={1.75} aria-hidden /></span>
      <span className="qn-sheet-action-label">{children}{hint && <small>{hint}</small>}</span>
      {selected && <Check size={18} className="ml-auto shrink-0 text-qn-accent" aria-hidden />}
    </button>
  )
}
