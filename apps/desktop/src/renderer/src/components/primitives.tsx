import { createContext, useContext, useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { Check, ChevronDown, ChevronRight } from 'lucide-react'
import { ContextMenu, DropdownMenu, HoverCard as RadixHoverCard, Popover, Select as RadixSelect, Tabs, Tooltip } from 'radix-ui'
import { t } from '@qn/codex-client'
import { cn } from '../lib/cn'
import { TITLEBAR_HEIGHT } from '../lib/layout'

/*
 * Radix Primitives 的薄封装：交互、键盘导航、焦点管理、读屏语义交给 Radix，外观统一用 qn-* token。
 * 浮层都 Portal 到 body，所以必须带 qn-no-drag，否则落在标题栏拖动区上会点不中。
 */

/** 浮层统一外观（见 styles.css 的 .qn-surface-float）；导出给非 Radix 浮层（斜杠菜单、划词工具条、右键菜单）复用。 */
export const floatSurface = 'qn-no-drag qn-float qn-surface-float z-50 text-ui'

export const menuItemClass =
  'flex min-h-8 cursor-default select-none items-center gap-2.5 rounded-lg px-2.5 py-1 outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-40 data-[highlighted]:bg-qn-hover data-[state=open]:bg-qn-hover'

const menuSeparatorClass = 'mx-1 my-1 h-px bg-qn-border'

type MenuItemProps = { icon?: ReactNode; hint?: ReactNode; danger?: boolean; children?: ReactNode }

export function MenuItemContent({ icon, hint, danger, children }: MenuItemProps) {
  return (
    <>
      {icon && <span className={cn('flex w-4 shrink-0 justify-center', !danger && 'text-qn-muted')}>{icon}</span>}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {hint && <span className="shrink-0 text-ui-sm text-qn-dim">{hint}</span>}
    </>
  )
}

// ---------- 下拉菜单 ----------

export const Menu = DropdownMenu.Root
export const MenuTrigger = DropdownMenu.Trigger
export const MenuGroup = DropdownMenu.Group

export function MenuContent({
  className,
  sideOffset = 6,
  align = 'start',
  ...props
}: ComponentProps<typeof DropdownMenu.Content>) {
  return (
    <DropdownMenu.Portal>
      <DropdownMenu.Content
        sideOffset={sideOffset}
        align={align}
        collisionPadding={8}
        className={cn(floatSurface, 'min-w-48 p-1', className)}
        {...props}
      />
    </DropdownMenu.Portal>
  )
}

export function MenuItem({
  className,
  icon,
  hint,
  danger,
  children,
  ...props
}: ComponentProps<typeof DropdownMenu.Item> & MenuItemProps) {
  return (
    <DropdownMenu.Item
      className={cn(menuItemClass, danger ? 'text-qn-danger' : 'text-qn-text', className)}
      {...props}
    >
      <MenuItemContent icon={icon} hint={hint} danger={danger}>{children}</MenuItemContent>
    </DropdownMenu.Item>
  )
}

export const MenuSub = DropdownMenu.Sub

/** 子菜单入口：外观同菜单项，右侧箭头表示还有下一级。 */
export function MenuSubTrigger({ className, icon, children, ...props }: ComponentProps<typeof DropdownMenu.SubTrigger> & Pick<MenuItemProps, 'icon'>) {
  return (
    <DropdownMenu.SubTrigger className={cn(menuItemClass, 'text-qn-text', className)} {...props}>
      <MenuItemContent icon={icon} hint={<ChevronRight size={14} aria-hidden />}>{children}</MenuItemContent>
    </DropdownMenu.SubTrigger>
  )
}

export function MenuSubContent({ className, sideOffset = 4, ...props }: ComponentProps<typeof DropdownMenu.SubContent>) {
  return (
    <DropdownMenu.Portal>
      <DropdownMenu.SubContent sideOffset={sideOffset} collisionPadding={8} className={cn(floatSurface, 'min-w-44 p-1', className)} {...props} />
    </DropdownMenu.Portal>
  )
}

export const MenuRadioGroup = DropdownMenu.RadioGroup

/** 单选菜单项：左侧功能图标，右侧勾选当前项，读屏读作 menuitemradio。 */
export function MenuRadioItem({
  className,
  icon,
  children,
  ...props
}: ComponentProps<typeof DropdownMenu.RadioItem> & Pick<MenuItemProps, 'icon'>) {
  return (
    <DropdownMenu.RadioItem className={cn(menuItemClass, 'text-qn-text', className)} {...props}>
      <MenuItemContent icon={icon}>{children}</MenuItemContent>
      <span className="flex w-4 shrink-0 justify-center">
        <DropdownMenu.ItemIndicator>
          <Check size={14} aria-hidden />
        </DropdownMenu.ItemIndicator>
      </span>
    </DropdownMenu.RadioItem>
  )
}

export function MenuLabel({ className, ...props }: ComponentProps<typeof DropdownMenu.Label>) {
  return <DropdownMenu.Label className={cn('px-2.5 pb-1 pt-1.5 text-ui-sm text-qn-dim', className)} {...props} />
}

export function MenuSeparator({ className, ...props }: ComponentProps<typeof DropdownMenu.Separator>) {
  return <DropdownMenu.Separator className={cn(menuSeparatorClass, className)} {...props} />
}

export function ContextMenuContent({ className, ...props }: ComponentProps<typeof ContextMenu.Content>) {
  return (
    <ContextMenu.Portal>
      <ContextMenu.Content className={cn(floatSurface, 'min-w-48 p-1', className)} {...props} />
    </ContextMenu.Portal>
  )
}

export function ContextMenuItem({
  className,
  icon,
  hint,
  danger,
  children,
  ...props
}: ComponentProps<typeof ContextMenu.Item> & MenuItemProps) {
  return (
    <ContextMenu.Item className={cn(menuItemClass, danger ? 'text-qn-danger' : 'text-qn-text', className)} {...props}>
      <MenuItemContent icon={icon} hint={hint} danger={danger}>{children}</MenuItemContent>
    </ContextMenu.Item>
  )
}

export function ContextMenuSeparator({ className, ...props }: ComponentProps<typeof ContextMenu.Separator>) {
  return <ContextMenu.Separator className={cn(menuSeparatorClass, className)} {...props} />
}

// ---------- 弹出面板 ----------

export const PopoverRoot = Popover.Root
export const PopoverTrigger = Popover.Trigger
export const PopoverAnchor = Popover.Anchor
export const PopoverClose = Popover.Close

export function PopoverContent({
  className,
  sideOffset = 6,
  align = 'start',
  ...props
}: ComponentProps<typeof Popover.Content>) {
  return (
    <Popover.Portal>
      <Popover.Content
        sideOffset={sideOffset}
        align={align}
        collisionPadding={8}
        className={cn(floatSurface, 'outline-none', className)}
        {...props}
      />
    </Popover.Portal>
  )
}

// ---------- 提示 ----------

export const tooltipDelay = 400
// 原生窗口按钮会盖住标题栏内的网页内容，提示从标题栏下沿开始避让。
export const tooltipCollisionPadding = { top: TITLEBAR_HEIGHT, right: 8, bottom: 8, left: 8 }
export const tooltipSurface = 'qn-no-drag qn-float qn-surface-float z-[60] max-w-[min(20rem,calc(100vw-1rem))] rounded-lg px-2.5 py-1.5 text-ui-sm leading-[max(1rem,1.2em)] wrap-anywhere'
export const tooltipEvents = new EventTarget()
const TooltipWindowContext = createContext({ revision: 0, active: true, restoringFocus: false })

export function TooltipProvider(props: ComponentProps<typeof Tooltip.Provider>) {
  const activity = useRef({ revision: 0, active: true, restoringFocus: false }).current

  useEffect(() => {
    const deactivate = () => {
      if (!activity.active) return
      activity.active = false
      activity.restoringFocus = true
      activity.revision++
      tooltipEvents.dispatchEvent(new Event('window-inactive'))
    }
    const activate = () => { activity.active = !document.hidden }
    const onVisibilityChange = () => {
      if (document.hidden) deactivate()
      else if (document.hasFocus()) activate()
    }
    const onInput = () => {
      if (activity.active) activity.restoringFocus = false
    }

    window.addEventListener('blur', deactivate)
    window.addEventListener('focus', activate)
    document.addEventListener('visibilitychange', onVisibilityChange)
    document.addEventListener('keydown', onInput, true)
    document.addEventListener('pointerdown', onInput, true)
    return () => {
      window.removeEventListener('blur', deactivate)
      window.removeEventListener('focus', activate)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      document.removeEventListener('keydown', onInput, true)
      document.removeEventListener('pointerdown', onInput, true)
    }
  }, [activity])

  return <TooltipWindowContext.Provider value={activity}><Tooltip.Provider {...props} /></TooltipWindowContext.Provider>
}

/** 悬停提示，替代原生 title（原生提示延迟长、样式不可控）。children 必须是能接收 ref 的单个元素。 */
export function Tip({
  label,
  side = 'top',
  align,
  className,
  children,
}: {
  label: ReactNode
  side?: 'top' | 'bottom' | 'left' | 'right'
  align?: 'start' | 'center' | 'end'
  className?: string
  children: ReactNode
}) {
  const activity = useContext(TooltipWindowContext)
  const [openRevision, setOpenRevision] = useState<number | null>(null)
  const open = openRevision === activity.revision
  const requestRevision = useRef(-1)
  const hovering = useRef(false)
  useEffect(() => {
    if (!open) return
    const close = () => setOpenRevision(null)
    // 鼠标进入另一个需要提示的列表项时，不保留 Radix 的悬停过渡区域。
    tooltipEvents.addEventListener('shared-open', close)
    tooltipEvents.addEventListener('window-inactive', close)
    return () => {
      tooltipEvents.removeEventListener('shared-open', close)
      tooltipEvents.removeEventListener('window-inactive', close)
    }
  }, [open])

  return (
    <Tooltip.Root open={open} onOpenChange={(value) => {
      if (!value) {
        setOpenRevision(null)
        return
      }
      // Radix 的悬停计时可能跨过窗口失焦，旧请求在回到窗口后也要作废。
      if (!activity.active || requestRevision.current !== activity.revision) return
      tooltipEvents.dispatchEvent(new Event('tip-open'))
      setOpenRevision(activity.revision)
    }}>
      <Tooltip.Trigger asChild data-qn-tip-trigger=""
        onPointerMove={(event) => {
          if (!activity.active) event.preventDefault()
          else if (event.pointerType !== 'touch' && !hovering.current) {
            hovering.current = true
            requestRevision.current = activity.revision
          }
        }}
        onPointerLeave={() => { hovering.current = false }}
        onFocus={(event) => {
          // 切回窗口可能恢复原控件的焦点，无须移动焦点来关闭提示。
          if (!activity.active || (activity.restoringFocus && !event.relatedTarget)) event.preventDefault()
          else requestRevision.current = activity.revision
        }}
      >{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side={side}
          align={align}
          sideOffset={6}
          collisionPadding={tooltipCollisionPadding}
          className={cn(tooltipSurface, 'whitespace-normal', className)}
        >
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}

// ---------- 悬浮卡片 ----------

/**
 * 悬停整行/整卡时展示详情（参照 Orca hover-card）：按下、右键或 Esc 后关闭，直到指针离开触发区前不再弹出，
 * 避免点击打开对话时卡片又跳出来；键盘只在 :focus-visible 时预览。触屏由 Radix 排除。
 */
export function HoverCard({
  trigger,
  children,
  disabled,
  openDelay = 450,
  closeDelay = 120,
  side = 'top',
  align = 'start',
  className,
}: {
  /** 单个能接收 ref 的元素。 */
  trigger: ReactNode
  children: ReactNode
  disabled?: boolean
  openDelay?: number
  closeDelay?: number
  side?: 'top' | 'bottom' | 'left' | 'right'
  align?: 'start' | 'center' | 'end'
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const blocked = useRef(false)
  const dismiss = () => {
    blocked.current = true
    setOpen(false)
  }
  const reset = () => { blocked.current = false }
  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])
  return (
    <RadixHoverCard.Root open={open && !disabled} openDelay={openDelay} closeDelay={closeDelay} onOpenChange={(next) => {
      if (next && (blocked.current || disabled)) return
      // 与共享提示互斥：卡片打开时收起当前的小提示。
      if (next) tooltipEvents.dispatchEvent(new Event('tip-open'))
      setOpen(next)
    }}>
      <RadixHoverCard.Trigger asChild
        onPointerDown={dismiss}
        onContextMenu={dismiss}
        onPointerLeave={reset}
        onBlur={reset}
        onFocus={(event) => {
          if (!(event.target instanceof Element && event.target.matches(':focus-visible'))) event.preventDefault()
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && open) {
            event.stopPropagation()
            dismiss()
          }
        }}
      >{trigger}</RadixHoverCard.Trigger>
      <RadixHoverCard.Portal>
        <RadixHoverCard.Content side={side} align={align} sideOffset={6} collisionPadding={tooltipCollisionPadding}
          onEscapeKeyDown={dismiss}
          className={cn(floatSurface, 'qn-scroll z-[60] max-h-(--radix-hover-card-content-available-height) overflow-y-auto overscroll-contain rounded-lg outline-none', className)}>
          {children}
        </RadixHoverCard.Content>
      </RadixHoverCard.Portal>
    </RadixHoverCard.Root>
  )
}

// ---------- 下拉选择 ----------

export type SelectOption = { value: string; label: ReactNode; icon?: ReactNode; description?: ReactNode; disabled?: boolean }
export type SelectGroup = { label?: ReactNode; options: SelectOption[] }

/**
 * 下拉选择（Radix Select），替代原生 <select>：原生下拉在 Windows 上是系统白底高亮、圆角与字号都不受控。
 * 触发器用底色与箭头标明可选择；下拉面板用浮层表面，宽度跟随触发器。传 options 或分组 groups 二选一。
 */
export function Select({
  value,
  onValueChange,
  onOpenChange,
  options,
  groups,
  placeholder = t('请选择'),
  disabled,
  className,
  'aria-label': ariaLabel,
}: {
  value: string
  onValueChange: (value: string) => void
  onOpenChange?: (open: boolean) => void
  options?: SelectOption[]
  groups?: SelectGroup[]
  placeholder?: string
  disabled?: boolean
  className?: string
  'aria-label'?: string
}) {
  const list: SelectGroup[] = groups ?? [{ options: options ?? [] }]
  const selectedIcon = list.flatMap((group) => group.options).find((option) => option.value === value)?.icon
  return (
    <RadixSelect.Root value={value} onValueChange={onValueChange} onOpenChange={onOpenChange} disabled={disabled}>
      <RadixSelect.Trigger
        aria-label={ariaLabel}
        className={cn(
          'qn-select-trigger flex items-center justify-between gap-2 text-left data-[placeholder]:text-qn-muted',
          className,
        )}
      >
        {selectedIcon && <span className="shrink-0" aria-hidden>{selectedIcon}</span>}
        <span className="min-w-0 flex-1 truncate">
          <RadixSelect.Value placeholder={placeholder} />
        </span>
        <RadixSelect.Icon className="shrink-0 text-qn-muted">
          <ChevronDown size={15} />
        </RadixSelect.Icon>
      </RadixSelect.Trigger>
      <RadixSelect.Portal>
        <RadixSelect.Content
          position="popper"
          sideOffset={4}
          collisionPadding={8}
          className={cn(
            floatSurface,
            'max-h-[min(320px,var(--radix-select-content-available-height))] w-[var(--radix-select-trigger-width)] overflow-hidden',
          )}
        >
          <RadixSelect.Viewport className="qn-scroll p-1">
            {list.map((group, index) => (
              <RadixSelect.Group key={index}>
                {index > 0 && <RadixSelect.Separator className={menuSeparatorClass} />}
                {group.label && (
                  <RadixSelect.Label className="px-2.5 pb-1 pt-1.5 text-ui-sm text-qn-dim">{group.label}</RadixSelect.Label>
                )}
                {group.options.map((option) => (
                  <RadixSelect.Item
                    key={option.value}
                    value={option.value}
                    disabled={option.disabled}
                    className="relative flex min-h-8 cursor-default select-none items-center gap-2 rounded-lg py-1.5 pl-2.5 pr-8 text-ui text-qn-text outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-40 data-[highlighted]:bg-qn-hover"
                  >
                    {option.icon && <span className="grid h-lh shrink-0 place-items-center self-start" aria-hidden>{option.icon}</span>}
                    <span className="min-w-0 flex-1">
                      <RadixSelect.ItemText>{option.label}</RadixSelect.ItemText>
                      {option.description && <span className="block text-ui-sm text-qn-dim">{option.description}</span>}
                    </span>
                    <RadixSelect.ItemIndicator className="absolute right-2.5 text-qn-text">
                      <Check size={14} />
                    </RadixSelect.ItemIndicator>
                  </RadixSelect.Item>
                ))}
              </RadixSelect.Group>
            ))}
          </RadixSelect.Viewport>
        </RadixSelect.Content>
      </RadixSelect.Portal>
    </RadixSelect.Root>
  )
}

// ---------- 标签页 ----------

export const TabsRoot = Tabs.Root

export function TabsList({ className, ...props }: ComponentProps<typeof Tabs.List>) {
  return <Tabs.List className={cn('flex items-center gap-1', className)} {...props} />
}

export function TabsTrigger({ className, ...props }: ComponentProps<typeof Tabs.Trigger>) {
  return (
    <Tabs.Trigger
      className={cn(
        'h-8 rounded-lg px-3 text-ui text-qn-muted outline-none hover:text-qn-text focus-visible:ring-1 focus-visible:ring-qn-outline-hover data-[state=active]:bg-qn-hover data-[state=active]:text-qn-text',
        className,
      )}
      {...props}
    />
  )
}

export function TabsContent({ className, ...props }: ComponentProps<typeof Tabs.Content>) {
  return <Tabs.Content className={cn('outline-none', className)} {...props} />
}
