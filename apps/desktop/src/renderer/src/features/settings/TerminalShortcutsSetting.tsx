import { useId, useRef, useState, type DragEvent } from 'react'
import { CornerDownLeft, Eye, EyeOff, GripVertical, Pencil, Plus, Trash2 } from 'lucide-react'
import { t } from '@qn/codex-client'
import {
  canonicalizeTerminalShortcut,
  newTerminalKeyId,
  normalizeTerminalCustomKey,
  removeTerminalKey,
  TERMINAL_KEY_LIMIT,
  TERMINAL_KEY_NAME_LIMIT,
  TERMINAL_KEY_TEXT_LIMIT,
  terminalKeyDetail,
  terminalKeyLabel,
  terminalShortcutConflict,
  terminalShortcutFromEvent,
  toggleTerminalKeyHidden,
  upsertTerminalKey,
  type TerminalCustomKey,
  type TerminalShortcutBar,
} from '../../../../shared/terminalShortcuts'
import { Checkbox, ErrorNote, IconButton, Modal } from '../../components/ui'
import { cn } from '../../lib/cn'
import { APP_TERMINAL_SHORTCUTS, saveTerminalShortcutBar, useTerminalShortcutBar } from '../terminal/terminalShortcutBarState'
import { settingText } from './settingsModel'

const DRAG_TYPE = 'application/x-qingcode-terminal-key'
type Drop = { id: string; after: boolean }

/** 把 id 移到 target 之前或之后；没有变化时返回原对象，避免无谓保存。 */
function reorderKeys(bar: TerminalShortcutBar, id: string, target: Drop): TerminalShortcutBar {
  const item = bar.keys.find((key) => key.id === id)
  if (!item || id === target.id) return bar
  const keys = bar.keys.filter((key) => key.id !== id)
  const anchor = keys.findIndex((key) => key.id === target.id)
  if (anchor === -1) return bar
  keys.splice(anchor + Number(target.after), 0, item)
  return keys.every((key, index) => key === bar.keys[index]) ? bar : { ...bar, keys }
}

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

export function TerminalShortcutsSetting() {
  const bar = useTerminalShortcutBar()
  const headingId = useId()
  const dragId = useRef<string | null>(null)
  const editorTrigger = useRef<HTMLButtonElement>(null)
  const [drop, setDrop] = useState<Drop | null>(null)
  const [editing, setEditing] = useState<TerminalCustomKey | null>(null)
  const full = bar.keys.length >= TERMINAL_KEY_LIMIT

  const edit = (trigger: HTMLButtonElement, item?: TerminalCustomKey) => {
    editorTrigger.current = trigger
    setEditing(item ?? { id: '', name: '', text: '', enter: true, shortcut: '' })
  }
  const clearDrag = () => {
    dragId.current = null
    setDrop(null)
  }
  const locateDrop = (event: DragEvent<HTMLLIElement>, id: string): Drop | null => {
    if (!dragId.current || dragId.current === id || !event.dataTransfer.types.includes(DRAG_TYPE)) return null
    const rect = event.currentTarget.getBoundingClientRect()
    return { id, after: event.clientY >= rect.top + rect.height / 2 }
  }

  return (
    <section aria-labelledby={headingId} className="border-b border-qn-card-divider py-3 last:border-b-0">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 id={headingId} className="text-ui-md font-medium text-qn-text">{settingText('terminalShortcuts').title}</h3>
          <p className="mt-1 text-ui-sm leading-5 text-qn-muted">{settingText('terminalShortcuts').description}</p>
        </div>
        <button type="button" className="qn-button-subtle flex shrink-0 items-center gap-1.5 disabled:opacity-40" disabled={full}
          onClick={(event) => edit(event.currentTarget)}>
          <Plus size={14} aria-hidden />{t('添加')}
        </button>
      </div>
      {full && <p className="mt-2 text-ui-sm text-qn-muted">{t('最多 {count} 个快捷键。', { count: TERMINAL_KEY_LIMIT })}</p>}
      <div className="mt-2">
        <Checkbox checked={!bar.collapsed} onChange={(shown) => void saveTerminalShortcutBar({ ...bar, collapsed: !shown })}>
          {t('在终端底部显示快捷键栏')}
        </Checkbox>
      </div>
      {bar.keys.length > 0 && (
        <ul className="mt-3 divide-y divide-qn-border rounded-lg bg-qn-inset px-2">
          {bar.keys.map((item, index) => {
            const label = terminalKeyLabel(item)
            const hidden = bar.hidden.includes(item.id)
            return (
              <li
                key={item.id}
                className="relative flex items-center gap-2 px-2 py-2"
                onDragOver={(event) => {
                  const target = locateDrop(event, item.id)
                  if (target) {
                    event.preventDefault()
                    event.dataTransfer.dropEffect = 'move'
                  }
                  setDrop((current) => current?.id === target?.id && current?.after === target?.after ? current : target)
                }}
                onDragLeave={(event) => {
                  if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
                  setDrop((current) => current?.id === item.id ? null : current)
                }}
                onDrop={(event) => {
                  const target = locateDrop(event, item.id)
                  if (target && dragId.current && event.dataTransfer.getData(DRAG_TYPE) === dragId.current) {
                    event.preventDefault()
                    void saveTerminalShortcutBar(reorderKeys(bar, dragId.current, target))
                  }
                  clearDrag()
                }}
              >
                {drop?.id === item.id && <span aria-hidden className={cn('pointer-events-none absolute inset-x-0 z-10 h-0.5 rounded-full bg-qn-accent', drop.after ? 'bottom-0' : 'top-0')} />}
                <IconButton
                  label={t('拖动排序 {name}', { name: label })}
                  tooltip={false}
                  size="sm"
                  aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                  draggable={bar.keys.length > 1}
                  onDragStart={(event) => {
                    dragId.current = item.id
                    event.dataTransfer.effectAllowed = 'move'
                    event.dataTransfer.setData(DRAG_TYPE, item.id)
                  }}
                  onDragEnd={clearDrag}
                  onKeyDown={(event) => {
                    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
                    const direction = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0
                    const anchor = bar.keys[index + direction]
                    if (!direction || !anchor) return
                    event.preventDefault()
                    void saveTerminalShortcutBar(reorderKeys(bar, item.id, { id: anchor.id, after: direction > 0 }))
                  }}
                >
                  <GripVertical size={15} aria-hidden />
                </IconButton>
                <div className={cn('min-w-0 flex-1', hidden && 'opacity-60')}>
                  <div className="flex items-center gap-1.5 text-ui font-medium text-qn-text">
                    <span className="truncate" data-qn-tip={label}>{label}</span>
                    {item.enter && <CornerDownLeft size={13} className="shrink-0 text-qn-muted" aria-label={t('发送后回车')} />}
                    {item.shortcut && <kbd className="shrink-0 rounded border border-qn-border px-1 text-ui-xs font-normal text-qn-muted">{item.shortcut}</kbd>}
                  </div>
                  <p className="truncate font-mono text-ui-sm text-qn-muted">{terminalKeyDetail(item)}</p>
                </div>
                <IconButton
                  label={hidden ? t('在栏中显示 {name}', { name: label }) : t('收进「⋯」菜单 {name}', { name: label })}
                  size="sm"
                  aria-pressed={hidden}
                  onClick={() => void saveTerminalShortcutBar(toggleTerminalKeyHidden(bar, item.id))}
                >
                  {hidden ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
                </IconButton>
                <IconButton label={t('编辑终端快捷键 {name}', { name: label })} size="sm" onClick={(event) => edit(event.currentTarget, item)}>
                  <Pencil size={14} aria-hidden />
                </IconButton>
                <IconButton label={t('删除终端快捷键 {name}', { name: label })} size="sm" danger
                  onClick={() => void saveTerminalShortcutBar(removeTerminalKey(bar, item.id))}>
                  <Trash2 size={14} aria-hidden />
                </IconButton>
              </li>
            )
          })}
        </ul>
      )}
      {editing && (
        <TerminalKeyEditor
          item={editing}
          bar={bar}
          onClose={() => setEditing(null)}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            editorTrigger.current?.focus()
          }}
          onSave={(fields) => {
            const next = upsertTerminalKey(bar, { ...fields, id: editing.id || newTerminalKeyId(bar) })
            if (next === bar) return false
            void saveTerminalShortcutBar(next)
            setEditing(null)
            return true
          }}
        />
      )}
    </section>
  )
}

function TerminalKeyEditor({ item, bar, onClose, onCloseAutoFocus, onSave }: {
  item: TerminalCustomKey
  bar: TerminalShortcutBar
  onClose: () => void
  onCloseAutoFocus: (event: Event) => void
  onSave: (fields: Omit<TerminalCustomKey, 'id'>) => boolean
}) {
  const [name, setName] = useState(item.name)
  const [text, setText] = useState(item.text)
  const [enter, setEnter] = useState(item.enter)
  const [shortcut, setShortcut] = useState(item.shortcut)
  const [recording, setRecording] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const formId = useId()
  const conflict = terminalShortcutConflictText(bar, item.id, shortcut)
  const valid = normalizeTerminalCustomKey({ id: 'preview', name, text, enter, shortcut }) !== null
  const multiline = /[\r\n]/.test(text)

  return (
    <Modal
      title={item.id ? t('编辑终端快捷键') : t('添加终端快捷键')}
      onClose={onClose}
      onCloseAutoFocus={onCloseAutoFocus}
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" className="qn-button-subtle" onClick={onClose}>{t('取消')}</button>
          <button type="submit" form={formId} className="qn-button disabled:opacity-40" disabled={!valid || conflict !== null}>{t('保存')}</button>
        </div>
      )}
    >
      <form id={formId} className="space-y-3" onSubmit={(event) => {
        event.preventDefault()
        if (!valid || conflict) return
        setError(onSave({ name: name.trim(), text, enter, shortcut }) ? null : t('保存终端快捷键失败'))
      }}>
        <label className="block text-qn-text">
          {t('按钮名称')}
          <input className="qn-input mt-1" value={name} maxLength={TERMINAL_KEY_NAME_LIMIT} placeholder={t('留空时显示发送的文本')}
            onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="block text-qn-text">
          {t('发送的文本')}
          <input className="qn-input mt-1 font-mono" value={text} required maxLength={TERMINAL_KEY_TEXT_LIMIT}
            placeholder={t('例如 /compact 或 git status')} onChange={(event) => setText(event.target.value)} />
        </label>
        {multiline && <p className="text-ui-sm text-qn-danger">{t('只能发送一行文本。')}</p>}
        <Checkbox checked={enter} onChange={setEnter}>{t('发送后回车')}</Checkbox>
        <div className="text-qn-text">
          <span>{t('终端内快捷键（可选）')}</span>
          <div className="mt-1 flex items-center gap-2">
            <input
              className={cn('qn-input flex-1 font-mono', recording && 'ring-1 ring-qn-accent')}
              readOnly
              aria-label={t('终端内快捷键')}
              value={recording ? t('请按下组合键…') : shortcut}
              placeholder={t('点击后按下组合键')}
              onFocus={() => setRecording(true)}
              onBlur={() => setRecording(false)}
              onKeyDown={(event) => {
                if (event.key === 'Tab') return
                if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) return
                event.preventDefault()
                event.stopPropagation()
                if ((event.key === 'Backspace' || event.key === 'Delete') && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
                  setShortcut('')
                  return
                }
                const combo = terminalShortcutFromEvent(event.nativeEvent)
                if (combo) setShortcut(combo)
              }}
            />
            {shortcut && <button type="button" className="qn-button-subtle" onClick={() => setShortcut('')}>{t('清除')}</button>}
          </div>
          <p className="mt-1 text-ui-sm text-qn-muted">{t('需包含 Ctrl、Alt 或 {meta}，也可以单独用 F1–F12；只在终端获得焦点时生效。按 Backspace 清除。', {
            meta: window.qn?.platform === 'darwin' ? 'Cmd' : 'Win',
          })}</p>
          {conflict && <p className="mt-1 text-ui-sm text-qn-danger" role="alert">{conflict}</p>}
        </div>
        <ErrorNote message={error} />
      </form>
    </Modal>
  )
}
