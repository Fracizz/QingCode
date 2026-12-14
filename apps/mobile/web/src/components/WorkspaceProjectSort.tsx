import { t } from '@qn/codex-client'
import { ArrowUpDown, Check, Clock, RotateCw } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { registerBackHandler } from '../backStack'

export function WorkspaceProjectSort({ recent, onChange, onApplyLatest }: {
  recent: boolean
  onChange: (recent: boolean) => void
  onApplyLatest?: () => void
}) {
  const [open, setOpen] = useState(false)
  const wrapper = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const menuId = useId()
  const manualLabel = t('手动排序')
  const recentLabel = t('最近更新')
  const mode = recent ? recentLabel : manualLabel
  const label = onApplyLatest ? t('项目排序（{mode}，有新顺序）', { mode }) : t('项目排序（{mode}）', { mode })
  const options = [
    { recent: false, label: manualLabel, Icon: ArrowUpDown },
    { recent: true, label: recentLabel, Icon: Clock },
  ]

  const closeMenu = useCallback(() => {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    if (!open) return
    menu.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus({ preventScroll: true })
    const unregister = registerBackHandler(closeMenu)
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !wrapper.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismissOutside, true)
    return () => {
      unregister()
      document.removeEventListener('pointerdown', dismissOutside, true)
    }
  }, [open, closeMenu])

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
      }
      closeMenu()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const items = [...event.currentTarget.querySelectorAll('button')]
    const index = items.findIndex((item) => item === document.activeElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
    items[next]?.focus({ preventScroll: true })
  }

  return (
    <div ref={wrapper} className="qn-workspace-sort-anchor">
      <button ref={trigger} type="button" className="qn-workspace-sort" aria-label={label}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
        data-active={recent} onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          setOpen(true)
        }}>
        <ArrowUpDown size={18} aria-hidden />
        {onApplyLatest && <span className="qn-workspace-sort-dot" aria-hidden />}
      </button>
      {open && (
        <div ref={menu} id={menuId} role="menu" aria-labelledby={`${menuId}-title`}
          className="qn-popover qn-workspace-sort-menu" onKeyDown={onMenuKeyDown}>
          <div id={`${menuId}-title`} className="qn-workspace-sort-title">{t('项目排序')}</div>
          <div role="group">
            {options.map(({ recent: value, label, Icon }) => (
              <button key={label} type="button" role="menuitemradio" aria-checked={recent === value} tabIndex={-1}
                className="qn-row qn-popover-row qn-workspace-sort-option"
                onClick={() => {
                  if (recent !== value) onChange(value)
                  closeMenu()
                }}>
                <Icon size={16} className="shrink-0 text-qn-muted" aria-hidden />
                <span className="flex-1">{label}</span>
                {recent === value && <Check size={16} className="shrink-0" aria-hidden />}
              </button>
            ))}
          </div>
          {onApplyLatest && <>
            <div role="separator" className="qn-workspace-sort-separator" />
            <button type="button" role="menuitem" tabIndex={-1} className="qn-row qn-popover-row qn-workspace-sort-option"
              onClick={() => {
                onApplyLatest()
                closeMenu()
              }}>
              <RotateCw size={16} className="shrink-0 text-qn-muted" aria-hidden />
              {t('应用最新顺序')}
            </button>
          </>}
        </div>
      )}
    </div>
  )
}
