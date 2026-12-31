import { t } from '@qn/codex-client'
import { MoreHorizontal } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { cn } from '../../lib/cn'
import { PANEL_HEADER_CLASS } from '../../lib/layout'
import { Menu, MenuContent, MenuTrigger, Tip } from '../primitives'
import { IconButton } from '../ui'
import { fitRightPanelTabs, tabLayoutWidth } from './rightPanelLayout'
import { RightPanelMenuItem, useRightPanels } from './useRightPanels'

const tabClass = 'h-7 w-7 shrink-0 rounded-md'

/**
 * 右侧面板顶部的标签条：列出全部面板，点一下切换，再点收起该面板。
 * 窄时从后往前收进「更多」，已打开的面板始终留在条上。
 */
export function RightPanelTabs({ title, trailing }: { title?: string; trailing?: ReactNode }) {
  const { items, select } = useRightPanels()
  const stripRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState<number | null>(null)
  const hasTitle = !!title

  useLayoutEffect(() => {
    const strip = stripRef.current
    if (!strip || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(tabLayoutWidth(entry.contentRect.width, items.length, hasTitle))
    })
    observer.observe(strip)
    return () => observer.disconnect()
  }, [items.length, hasTitle])

  const { visible, overflow, showTitle } = fitRightPanelTabs(items, width)
  return (
    <div role="toolbar" aria-label={t('右侧面板')}
      className={cn(PANEL_HEADER_CLASS, 'qn-toolbar flex shrink-0 items-center gap-1 border-b border-qn-border bg-qn-sidebar px-2')} data-no-drag>
      <div ref={stripRef} className="flex min-w-0 flex-1 items-center gap-0.5">
        {visible.map((item) => (
          <IconButton key={item.id} className={tabClass} aria-pressed={item.checked}
            label={item.hint ? t('{label}（{hint}）', { label: item.label, hint: item.hint }) : item.label}
            onClick={() => select(item.id, item.checked)}>
            {item.icon}
          </IconButton>
        ))}
        {overflow.length > 0 && (
          <Menu>
            <Tip label={t('更多面板')} side="bottom">
              <MenuTrigger asChild>
                <IconButton label={t('更多面板')} tooltip={false} className={tabClass}>
                  <MoreHorizontal size={16} aria-hidden />
                </IconButton>
              </MenuTrigger>
            </Tip>
            <MenuContent align="start">
              {overflow.map((item) => <RightPanelMenuItem key={item.id} item={item} onSelect={() => select(item.id, item.checked)} />)}
            </MenuContent>
          </Menu>
        )}
        {title && showTitle && <span className="ml-1 min-w-0 flex-1 truncate text-ui-sm text-qn-muted">{title}</span>}
      </div>
      {trailing}
    </div>
  )
}
