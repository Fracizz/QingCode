import { useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, Send } from 'lucide-react'
import { COMPACT_COMMAND, t } from '@qn/codex-client'
import { Menu, MenuContent, MenuItem, MenuTrigger, Tip } from '../../components/primitives'
import { cn } from '../../lib/cn'
import type { ComposerShortcut } from './shortcuts'

export type ShortcutAction = 'fill' | 'send' | 'queue'
const chipClass = 'qn-composer-control inline-flex h-7 max-w-48 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-ui-sm font-medium'
const buttonClass = 'min-w-0 text-qn-text disabled:opacity-50'
const previewClass = 'qn-scroll max-h-[min(16rem,50vh)] overflow-y-auto'

function actionLabel(action: ShortcutAction) {
  return action === 'fill' ? t('填入文字') : action === 'send' ? t('发送') : t('排队')
}

function ShortcutLabel({ name, command }: { name: string; command?: string }) {
  if (!command) return <span className="truncate">{name}</span>
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {name !== command && <span className="min-w-0 truncate">{name}</span>}
      <code className="qn-inline-code shrink-0">{command}</code>
    </span>
  )
}

export function ComposerShortcutBar({ shortcuts, disabled, pendingId, actionFor, onActivate }: {
  shortcuts: readonly ComposerShortcut[]
  disabled: boolean
  pendingId: string | null
  actionFor: (shortcut: ComposerShortcut) => ShortcutAction
  onActivate: (shortcut: ComposerShortcut) => boolean
}) {
  const rowRef = useRef<HTMLDivElement>(null)
  const probeRef = useRef<HTMLDivElement>(null)
  const [visibleCount, setVisibleCount] = useState(shortcuts.length)
  const selectedFromMenu = useRef(false)

  useLayoutEffect(() => {
    const row = rowRef.current
    const probe = probeRef.current
    if (!row || !probe) return

    const measure = () => {
      const width = row.getBoundingClientRect().width
      const gap = Number.parseFloat(getComputedStyle(probe).columnGap) || 0
      const widths = Array.from(probe.children, (node) => node.getBoundingClientRect().width)
      const moreWidth = widths.pop() ?? 0
      const total = widths.reduce((sum, item) => sum + item, 0) + gap * Math.max(0, widths.length - 1)
      if (total <= width) {
        setVisibleCount(widths.length)
        return
      }
      // 从左到右保留标签，并预留「更多」按钮的位置。
      let remaining = width - moreWidth
      let count = 0
      for (const item of widths) {
        if (item + gap > remaining) break
        remaining -= item + gap
        count++
      }
      setVisibleCount(count)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    observer.observe(probe)
    return () => observer.disconnect()
  }, [shortcuts])

  const entries = shortcuts.map((shortcut) => ({
    shortcut, command: shortcut.text.trim().toLowerCase() === COMPACT_COMMAND ? COMPACT_COMMAND : undefined,
  }))
  const overflow = entries.slice(visibleCount)
  const more = <>{t('更多')}<ChevronDown size={13} className="shrink-0" aria-hidden /></>

  return (
    <div className="relative mb-1.5 min-w-0">
      <div ref={rowRef} role="group" aria-label={t('输入框快捷标签')} className="flex min-w-0 items-center gap-1.5">
        {entries.slice(0, visibleCount).map(({ shortcut, command }) => {
          const action = actionLabel(actionFor(shortcut))
          const label = command && command !== shortcut.name ? `${shortcut.name} ${command}` : shortcut.name
          return (
            <Tip key={shortcut.id} align="start" className={previewClass} label={
              <>
                <div className="whitespace-pre-wrap">{shortcut.text}</div>
                <div className="mt-1 text-ui-xs text-qn-muted">{action}</div>
              </>
            }>
              <button
                type="button"
                className={cn(chipClass, buttonClass)}
                aria-label={`${label} · ${action}`}
                disabled={disabled || pendingId === shortcut.id}
                onKeyDown={(event) => {
                  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
                }}
                onClick={(event) => {
                  if (event.detail <= 1) onActivate(shortcut)
                }}
              >
                {shortcut.send && <Send size={13} className="shrink-0" aria-hidden />}
                <ShortcutLabel name={shortcut.name} command={command} />
              </button>
            </Tip>
          )
        })}
        {overflow.length > 0 && (
          <Menu modal={false}>
            <MenuTrigger asChild>
              <button type="button" className={cn(chipClass, buttonClass, 'max-w-full')} disabled={disabled}>{more}</button>
            </MenuTrigger>
            <MenuContent
              side="top"
              align="start"
              className="qn-chat-float qn-scroll max-h-(--radix-dropdown-menu-content-available-height) max-w-80 overflow-y-auto overscroll-contain"
              onCloseAutoFocus={(event) => {
                if (selectedFromMenu.current) event.preventDefault()
                selectedFromMenu.current = false
              }}
            >
              {overflow.map(({ shortcut, command }) => (
                <Tip key={shortcut.id} side="right" align="start" className={cn(previewClass, 'whitespace-pre-wrap')}
                  label={shortcut.text}>
                  <MenuItem
                    disabled={disabled || pendingId === shortcut.id}
                    textValue={shortcut.name}
                    icon={shortcut.send ? <Send size={13} aria-hidden /> : undefined}
                    hint={actionLabel(actionFor(shortcut))}
                    onSelect={() => { selectedFromMenu.current = onActivate(shortcut) }}
                  ><ShortcutLabel name={shortcut.name} command={command} /></MenuItem>
                </Tip>
              ))}
            </MenuContent>
          </Menu>
        )}
      </div>
      <div aria-hidden className="pointer-events-none invisible absolute inset-x-0 top-0 h-0 overflow-hidden">
        <div ref={probeRef} className="flex w-max gap-1.5">
          {entries.map(({ shortcut, command }) => (
            <span key={shortcut.id} className={chipClass}>
              {shortcut.send && <Send size={13} className="shrink-0" />}
              <ShortcutLabel name={shortcut.name} command={command} />
            </span>
          ))}
          <span className={chipClass}>{more}</span>
        </div>
      </div>
    </div>
  )
}
