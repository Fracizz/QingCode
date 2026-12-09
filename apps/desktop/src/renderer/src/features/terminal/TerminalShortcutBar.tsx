import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronUp, Ellipsis, Plus, Settings2 } from 'lucide-react'
import { t } from '@qn/codex-client'
import {
  fitTerminalKeyCount,
  terminalKeyDetail,
  terminalKeyLabel,
  type TerminalCustomKey,
} from '../../../../shared/terminalShortcuts'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, Tip } from '../../components/primitives'
import { IconButton } from '../../components/ui'
import { cn } from '../../lib/cn'
import { openTerminalShortcutManager } from '../settings/terminalShortcutManagerState'
import { setTerminalShortcutBarCollapsed, useTerminalShortcutBar } from './terminalShortcutBarState'

const GAP = 6
// 无边框的浅底胶囊：一排键不再是一串描边方框，视觉上更轻；悬停加深底色。
const keyClass = 'qn-press inline-flex h-6 max-w-40 shrink-0 items-center rounded-md bg-qn-hover px-2.5 text-ui-xs text-qn-text enabled:hover:bg-qn-active disabled:opacity-40'

function keyTip(key: TerminalCustomKey) {
  const detail = terminalKeyDetail(key)
  return key.shortcut ? `${detail}（${key.shortcut}）` : detail
}

// 是否回车已写在悬停提示与读屏标签里（terminalKeyDetail 末尾的 ↵），每个键都挂回车图标只会添噪。
function KeyContent({ item }: { item: TerminalCustomKey }) {
  return <span className="truncate">{terminalKeyLabel(item)}</span>
}

/**
 * 终端底部的快捷键栏：点击即把文本发送到本终端，按下时不抢走 xterm 焦点。
 * 放不下的键和在设置里隐藏的键收进「⋯」菜单；收起状态所有终端共用。
 */
export function TerminalShortcutBar({ disabled, onKey, status }: {
  disabled: boolean
  onKey: (key: TerminalCustomKey) => void
  /** 并入栏右侧的目标状态：终端对话不再单独占一行底栏。栏太窄时让位给快捷键。 */
  status?: ReactNode
}) {
  const bar = useTerminalShortcutBar()
  const hidden = new Set(bar.hidden)
  const shownKeys = bar.keys.filter((item) => !hidden.has(item.id))
  const hiddenKeys = bar.keys.filter((item) => hidden.has(item.id))
  const probeRef = useRef<HTMLDivElement>(null)
  const keysRef = useRef<HTMLDivElement>(null)
  const [fit, setFit] = useState(shownKeys.length)
  const [menuOpen, setMenuOpen] = useState(false)
  const measureKey = shownKeys.map((item) => `${item.id}\n${terminalKeyLabel(item)}\n${item.enter}`).join('\n')

  // 隐藏的测量行渲染全部按钮取宽度；直接量键区自身宽度（已扣除栏内边距和右侧按钮），宽度变化时重算能放下几个。
  useLayoutEffect(() => {
    const keys = keysRef.current
    const probe = probeRef.current
    if (!keys || !probe) return
    const measure = () => {
      const widths = Array.from(probe.children, (node) => (node as HTMLElement).offsetWidth)
      setFit(fitTerminalKeyCount(widths, keys.clientWidth, GAP))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(keys)
    return () => observer.disconnect()
  }, [measureKey])

  const visibleKeys = shownKeys.slice(0, fit)
  const spilled = [...shownKeys.slice(fit), ...hiddenKeys]
  const press = (item: TerminalCustomKey) => {
    if (!disabled) onKey(item)
  }

  return (
    <div
      role="toolbar"
      aria-label={t('终端快捷键栏')}
      className="@container relative flex h-8 shrink-0 items-center gap-1 border-t border-qn-border px-2"
      onContextMenu={(event) => {
        // 栏内右键打开「⋯」菜单，而不是终端右键菜单。
        event.preventDefault()
        event.stopPropagation()
        setMenuOpen(true)
      }}
    >
      <div ref={keysRef} className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
        {bar.keys.length === 0 && (
          <button type="button" className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-ui-xs text-qn-muted hover:bg-qn-hover hover:text-qn-text"
            onMouseDown={(event) => event.preventDefault()} onClick={() => openTerminalShortcutManager('new')}>
            <Plus size={12} aria-hidden />{t('添加终端快捷键')}
          </button>
        )}
        {visibleKeys.map((item) => (
          <Tip key={item.id} label={keyTip(item)}>
            <button
              type="button"
              className={keyClass}
              disabled={disabled}
              aria-label={`${terminalKeyLabel(item)} · ${keyTip(item)}`}
              aria-keyshortcuts={item.shortcut || undefined}
              // 不抢走 xterm 焦点，点完可以接着打字。
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                if (event.detail <= 1) press(item)
              }}
            >
              <KeyContent item={item} />
            </button>
          </Tip>
        ))}
      </div>
      {status && (
        <div className="ml-1 flex min-w-0 shrink-0 items-baseline gap-x-3 border-l border-qn-border pl-2.5 text-ui-xs text-qn-muted @max-[24rem]:hidden">
          {status}
        </div>
      )}
      <div className="flex shrink-0 items-center gap-0.5">
        <Menu modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
          <MenuTrigger asChild>
            <IconButton size="sm" label={t('更多快捷键')} onMouseDown={(event) => event.preventDefault()}>
              <Ellipsis size={14} />
            </IconButton>
          </MenuTrigger>
          <MenuContent side="top" align="end" collisionPadding={8}
            className="qn-scroll max-h-(--radix-dropdown-menu-content-available-height) max-w-80 overflow-y-auto"
            onCloseAutoFocus={(event) => event.preventDefault()}>
            {spilled.map((item) => (
              <MenuItem key={item.id} disabled={disabled} textValue={terminalKeyLabel(item)}
                hint={item.shortcut || undefined} onSelect={() => press(item)}>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{terminalKeyLabel(item)}</span>
                  <span className="truncate text-ui-xs text-qn-muted">{terminalKeyDetail(item)}</span>
                </span>
              </MenuItem>
            ))}
            {spilled.length > 0 && <MenuSeparator />}
            <MenuItem icon={<Settings2 size={14} />} onSelect={() => openTerminalShortcutManager()}>{t('配置快捷键栏…')}</MenuItem>
            <MenuItem icon={<ChevronDown size={14} />} onSelect={() => void setTerminalShortcutBarCollapsed(true)}>{t('收起快捷键栏')}</MenuItem>
          </MenuContent>
        </Menu>
        <IconButton size="sm" label={t('收起快捷键栏')} aria-expanded onMouseDown={(event) => event.preventDefault()}
          onClick={() => void setTerminalShortcutBarCollapsed(true)}>
          <ChevronDown size={14} />
        </IconButton>
      </div>
      <div aria-hidden className="pointer-events-none invisible absolute inset-x-0 top-0 h-0 overflow-hidden">
        <div ref={probeRef} className="flex w-max gap-1.5">
          {shownKeys.map((item) => <span key={item.id} className={keyClass}><KeyContent item={item} /></span>)}
        </div>
      </div>
    </div>
  )
}

/** 收起后浮在终端右下角的展开按钮，不占高度，避免改变终端行数。 */
export function TerminalShortcutBarExpand({ className }: { className?: string }) {
  return (
    <IconButton size="sm" label={t('展开快捷键栏')} aria-expanded={false} tooltipSide="left"
      className={cn('absolute bottom-1 right-3 z-10 bg-qn-panel/80', className)}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => void setTerminalShortcutBarCollapsed(false)}>
      <ChevronUp size={13} />
    </IconButton>
  )
}
