import { useId } from 'react'
import { t } from '@qn/codex-client'
import {
  canonicalizeTerminalShortcut,
  terminalKeyDetail,
  terminalKeyLabel,
  terminalShortcutConflict,
  type TerminalShortcutBar,
} from '../../../../shared/terminalShortcuts'
import { Checkbox } from '../../components/ui'
import { Tip } from '../../components/primitives'
import { cn } from '../../lib/cn'
import { APP_TERMINAL_SHORTCUTS, saveTerminalShortcutBar, useTerminalShortcutBar } from '../terminal/terminalShortcutBarState'
import { settingText } from './settingsModel'
import { openTerminalShortcutManager } from './terminalShortcutManagerState'

/** 设置页只预览前几个键，其余折成「+N」，完整列表在管理弹窗里。 */
const PREVIEW_COUNT = 6

/** 组合键冲突的提示文字；没有冲突返回 null。 */
export function terminalShortcutConflictText(bar: TerminalShortcutBar, id: string, shortcut: string): string | null {
  if (!shortcut) return null
  if (APP_TERMINAL_SHORTCUTS.includes(canonicalizeTerminalShortcut(shortcut))) return t('{shortcut} 用于切换终端面板，请换一个组合。', { shortcut })
  const conflict = terminalShortcutConflict(bar, id, shortcut)
  if (!conflict) return null
  return conflict.kind === 'terminal'
    ? t('{shortcut} 是终端的复制、粘贴、中断、换行、搜索或清屏键，请换一个组合。', { shortcut })
    : t('{shortcut} 已分配给「{name}」。', { shortcut, name: terminalKeyLabel(conflict.key) })
}

/**
 * 设置页里的摘要行：高度固定，不随键的数量增长。添加、编辑、排序和收起都在管理弹窗里完成。
 */
export function TerminalShortcutsSetting() {
  const bar = useTerminalShortcutBar()
  const headingId = useId()
  const preview = bar.keys.slice(0, PREVIEW_COUNT)
  const rest = bar.keys.length - preview.length

  return (
    <section aria-labelledby={headingId} className="border-b border-qn-card-divider py-3 last:border-b-0">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 id={headingId} className="text-ui-md font-medium text-qn-text">{settingText('terminalShortcuts').title}</h3>
          <p className="mt-1 text-ui-sm leading-5 text-qn-muted">{settingText('terminalShortcuts').description}</p>
        </div>
        <button type="button" className="qn-button-subtle shrink-0" onClick={() => openTerminalShortcutManager()}>
          {bar.keys.length ? t('管理…') : t('添加…')}
        </button>
      </div>
      <div className="mt-2">
        <Checkbox checked={!bar.collapsed} onChange={(shown) => void saveTerminalShortcutBar({ ...bar, collapsed: !shown })}>
          {t('在终端底部显示快捷键栏')}
        </Checkbox>
      </div>
      {bar.keys.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5" aria-label={t('终端快捷键预览')} role="group">
          {preview.map((item) => (
            <Tip key={item.id} label={terminalKeyDetail(item)}>
              <button
                type="button"
                className={cn('qn-press inline-flex h-6 max-w-40 items-center rounded-md bg-qn-hover px-2.5 text-ui-xs text-qn-text hover:bg-qn-active',
                  bar.hidden.includes(item.id) && 'text-qn-muted')}
                aria-label={t('编辑终端快捷键 {name}', { name: terminalKeyLabel(item) })}
                onClick={() => openTerminalShortcutManager(item.id)}
              >
                <span className="truncate">{terminalKeyLabel(item)}</span>
              </button>
            </Tip>
          ))}
          {rest > 0 && (
            <button type="button" className="inline-flex h-6 items-center rounded-md px-1.5 text-ui-xs text-qn-muted hover:bg-qn-hover hover:text-qn-text"
              onClick={() => openTerminalShortcutManager()}>
              {t('+{count} 个', { count: rest })}
            </button>
          )}
        </div>
      )}
    </section>
  )
}
