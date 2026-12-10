import { useEffect, useId, useRef, useState, type DragEvent } from 'react'
import { Dialog } from 'radix-ui'
import { ArrowLeft, Eye, EyeOff, GripVertical, Plus, Search } from 'lucide-react'
import { t } from '@qn/codex-client'
import {
  newTerminalKeyId,
  normalizeTerminalCustomKey,
  removeTerminalKey,
  TERMINAL_KEY_LIMIT,
  TERMINAL_KEY_NAME_LIMIT,
  TERMINAL_KEY_TEXT_LIMIT,
  terminalKeyDetail,
  terminalKeyLabel,
  terminalShortcutFromEvent,
  toggleTerminalKeyHidden,
  upsertTerminalKey,
} from '../../../../shared/terminalShortcuts'
import { Checkbox, EmptyState, ErrorNote, IconButton, Modal } from '../../components/ui'
import { cn } from '../../lib/cn'
import { saveTerminalShortcutBar, useTerminalShortcutBar } from '../terminal/terminalShortcutBarState'
import {
  EMPTY_TERMINAL_KEY_DRAFT,
  filterTerminalKeys,
  neighborAfterRemoval,
  reorderTerminalKeys,
  sameTerminalKeyDraft,
  terminalKeyDraft,
  type TerminalKeyDraft,
  type TerminalKeyDrop,
} from './terminalShortcutManagerModel'
import { closeTerminalShortcutManager, useTerminalShortcutManager, type TerminalShortcutManagerInitial } from './terminalShortcutManagerState'
import { terminalShortcutConflictText } from './TerminalShortcutsSetting'

const DRAG_TYPE = 'application/x-qingcode-terminal-key'
/** 选中值：键 id；NEW 表示添加表单；null 表示未选中。 */
const NEW = ''
type Selection = string | null
type Pending = { kind: 'select'; id: Selection } | { kind: 'close' }

/** App 挂载一次；设置页「管理…」和终端栏「⋯ → 配置快捷键栏…」都打开它。 */
export function TerminalShortcutManagerHost() {
  const open = useTerminalShortcutManager((state) => state.open)
  const initial = useTerminalShortcutManager((state) => state.initial)
  return open ? <TerminalShortcutManager initial={initial} onClose={closeTerminalShortcutManager} /> : null
}

/**
 * 快捷键多时在设置页平铺会把页面拉得很长，所以集中到弹窗：左栏是唯一的滚动区，负责搜索、排序和显示/隐藏；
 * 右栏编辑选中项，不再叠一层编辑弹窗，可以连续修改多条。窄窗口下两栏改为先列表、后表单。
 */
export function TerminalShortcutManager({ initial, onClose }: { initial: TerminalShortcutManagerInitial; onClose: () => void }) {
  const bar = useTerminalShortcutBar()
  const formId = useId()
  const listRef = useRef<HTMLUListElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const allowClose = useRef(false)
  const dragId = useRef<string | null>(null)
  const [selected, setSelected] = useState<Selection>(() => {
    if (initial === 'new' || bar.keys.length === 0) return NEW
    return bar.keys.some((key) => key.id === initial) ? initial! : bar.keys[0]!.id
  })
  const item = selected ? bar.keys.find((key) => key.id === selected) : undefined
  const [draft, setDraft] = useState<TerminalKeyDraft>(() => terminalKeyDraft(item))
  const [query, setQuery] = useState('')
  const [pending, setPending] = useState<Pending | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [drop, setDrop] = useState<TerminalKeyDrop | null>(null)
  const [reveal, setReveal] = useState<string | null>(null)
  // 窄窗口只显示一栏：选中某项或点「添加」后进入表单。
  const [detail, setDetail] = useState(initial === 'new')

  // 选中的键被删掉（或保存失败回滚）后不再有对应条目，退回未选中，避免表单编辑一条不存在的键。
  const missing = selected !== null && selected !== NEW && !item
  const editing = selected === NEW || Boolean(item)
  const dirty = editing && !sameTerminalKeyDraft(draft, terminalKeyDraft(item))
  const filtering = query.trim() !== ''
  const visible = filterTerminalKeys(bar.keys, query)
  const sortable = !filtering && bar.keys.length > 1
  const full = bar.keys.length >= TERMINAL_KEY_LIMIT
  const hiddenCount = bar.hidden.length

  useEffect(() => {
    if (missing) setSelected(null)
  }, [missing])

  // 新增或切换后把选中行滚进视野，并短暂高亮，避免排在末尾时以为没加上。
  useEffect(() => {
    if (!reveal) return
    listRef.current?.querySelector(`[data-key-id="${reveal}"]`)?.scrollIntoView?.({ block: 'nearest' })
    const timer = setTimeout(() => setReveal(null), 1200)
    return () => clearTimeout(timer)
  }, [reveal])

  const applySelect = (id: Selection) => {
    setSelected(id)
    setDraft(terminalKeyDraft(id ? bar.keys.find((key) => key.id === id) : undefined))
    setPending(null)
    setConfirmDelete(false)
    setError(null)
    setDetail(id !== null)
  }
  const select = (id: Selection) => {
    if (id === selected && id !== null) {
      setDetail(true)
      return
    }
    if (dirty) setPending({ kind: 'select', id })
    else applySelect(id)
  }
  const discard = () => {
    if (!pending) return
    if (pending.kind === 'select') {
      applySelect(pending.id)
      return
    }
    // 走 Dialog.Close 才会播关闭动画；此时草稿仍是脏的，用标记放行一次。
    allowClose.current = true
    setPending(null)
    closeRef.current?.click()
  }

  const valid = normalizeTerminalCustomKey({ id: 'preview', ...draft }) !== null
  const conflict = editing ? terminalShortcutConflictText(bar, selected ?? NEW, draft.shortcut) : null
  const save = () => {
    if (!editing || !valid || conflict) return
    const id = selected || newTerminalKeyId(bar)
    const next = upsertTerminalKey(bar, { ...draft, name: draft.name.trim(), id })
    const saved = next.keys.find((key) => key.id === id)
    if (next === bar || !saved) {
      setError(t('保存终端快捷键失败'))
      return
    }
    void saveTerminalShortcutBar(next)
    setSelected(id)
    setDraft(terminalKeyDraft(saved))
    setError(null)
    setPending(null)
    if (selected === NEW) {
      // 新键排在末尾；有搜索词时清掉，确保它出现在列表里。
      setQuery('')
      setReveal(id)
    }
    // 提示「未保存」时直接点了保存：保存后继续刚才被拦下的切换或关闭。
    if (pending?.kind === 'select') applySelect(pending.id)
    else if (pending?.kind === 'close') {
      allowClose.current = true
      closeRef.current?.click()
    }
  }
  const remove = () => {
    if (!item) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    const neighbor = neighborAfterRemoval(visible, item.id) ?? neighborAfterRemoval(bar.keys, item.id)
    void saveTerminalShortcutBar(removeTerminalKey(bar, item.id))
    const next = neighbor ? bar.keys.find((key) => key.id === neighbor) : undefined
    setSelected(next ? next.id : null)
    setDraft(terminalKeyDraft(next))
    setConfirmDelete(false)
    setError(null)
    setPending(null)
    setDetail(false)
  }

  const clearDrag = () => {
    dragId.current = null
    setDrop(null)
  }
  const locateDrop = (event: DragEvent<HTMLLIElement>, id: string): TerminalKeyDrop | null => {
    if (!dragId.current || dragId.current === id || !event.dataTransfer.types.includes(DRAG_TYPE)) return null
    const rect = event.currentTarget.getBoundingClientRect()
    return { id, after: event.clientY >= rect.top + rect.height / 2 }
  }

  const draftLabel = item ? terminalKeyLabel(item) : t('新快捷键')

  return (
    <Modal
      title={t('终端快捷键')}
      width="max-w-3xl"
      onClose={onClose}
      beforeClose={() => {
        if (!dirty || allowClose.current) return true
        setPending({ kind: 'close' })
        return false
      }}
      bodyClassName="flex h-[560px] overflow-hidden p-0"
      footer={(
        <div className="flex items-center justify-between gap-3">
          <span className="text-ui-sm text-qn-muted">
            {t('共 {count} 个，{hidden} 个收进「⋯」菜单', { count: bar.keys.length, hidden: hiddenCount })}
          </span>
          <Dialog.Close asChild>
            <button ref={closeRef} type="button" className="qn-button-subtle">{t('完成')}</button>
          </Dialog.Close>
        </div>
      )}
    >
      <div className={cn('flex min-h-0 w-full flex-col border-qn-border sm:w-72 sm:shrink-0 sm:border-r', detail && 'max-sm:hidden')}>
        <div className="flex items-center gap-2 px-3 pb-2 pt-1">
          <label className="relative min-w-0 flex-1">
            <Search size={14} aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-qn-muted" />
            <input
              type="search"
              className="qn-input pl-8"
              value={query}
              aria-label={t('搜索终端快捷键')}
              placeholder={t('搜索名称、文本或组合键')}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <IconButton label={full ? t('最多 {count} 个快捷键。', { count: TERMINAL_KEY_LIMIT }) : t('添加终端快捷键')}
            disabled={full} onClick={() => select(NEW)}>
            <Plus size={16} aria-hidden />
          </IconButton>
        </div>
        {filtering && bar.keys.length > 1 && <p className="px-3 pb-1 text-ui-xs text-qn-muted">{t('清空搜索后可调整顺序。')}</p>}
        {bar.keys.length === 0 ? (
          <EmptyState>{t('还没有终端快捷键。')}</EmptyState>
        ) : visible.length === 0 ? (
          <EmptyState>{t('没有匹配的快捷键。')}</EmptyState>
        ) : (
          <ul ref={listRef} aria-label={t('终端快捷键列表')} className="qn-scroll min-h-0 flex-1 space-y-px overflow-y-auto px-2 pb-2">
            {visible.map((key) => {
              const label = terminalKeyLabel(key)
              const hidden = bar.hidden.includes(key.id)
              const active = key.id === selected
              return (
                <li
                  key={key.id}
                  data-key-id={key.id}
                  className={cn(
                    'group relative flex items-center gap-0.5 rounded-md pr-1 transition-colors',
                    active ? 'bg-qn-active' : 'hover:bg-qn-hover',
                    reveal === key.id && 'bg-qn-accent/15',
                  )}
                  onDragOver={(event) => {
                    const target = locateDrop(event, key.id)
                    if (target) {
                      event.preventDefault()
                      event.dataTransfer.dropEffect = 'move'
                    }
                    setDrop((current) => current?.id === target?.id && current?.after === target?.after ? current : target)
                  }}
                  onDragLeave={(event) => {
                    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
                    setDrop((current) => current?.id === key.id ? null : current)
                  }}
                  onDrop={(event) => {
                    const target = locateDrop(event, key.id)
                    if (target && dragId.current && event.dataTransfer.getData(DRAG_TYPE) === dragId.current) {
                      event.preventDefault()
                      void saveTerminalShortcutBar(reorderTerminalKeys(bar, dragId.current, target))
                    }
                    clearDrag()
                  }}
                >
                  {drop?.id === key.id && <span aria-hidden className={cn('pointer-events-none absolute inset-x-0 z-10 h-0.5 rounded-full bg-qn-accent', drop.after ? '-bottom-px' : '-top-px')} />}
                  <IconButton
                    label={t('拖动排序 {name}', { name: label })}
                    tooltip={false}
                    size="sm"
                    disabled={!sortable}
                    aria-keyshortcuts={sortable ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
                    draggable={sortable}
                    onDragStart={(event) => {
                      dragId.current = key.id
                      event.dataTransfer.effectAllowed = 'move'
                      event.dataTransfer.setData(DRAG_TYPE, key.id)
                    }}
                    onDragEnd={clearDrag}
                    onKeyDown={(event) => {
                      if (!sortable || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
                      const direction = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0
                      const index = bar.keys.findIndex((entry) => entry.id === key.id)
                      const anchor = bar.keys[index + direction]
                      if (!direction || !anchor) return
                      event.preventDefault()
                      void saveTerminalShortcutBar(reorderTerminalKeys(bar, key.id, { id: anchor.id, after: direction > 0 }))
                    }}
                  >
                    <GripVertical size={14} aria-hidden />
                  </IconButton>
                  <button
                    type="button"
                    aria-current={active || undefined}
                    className={cn('flex h-8 min-w-0 flex-1 items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover', hidden && 'opacity-60')}
                    onClick={() => select(key.id)}
                  >
                    <span className={cn('truncate text-ui text-qn-text', key.name ? 'max-w-[55%] shrink-0' : 'font-mono')}>{label}</span>
                    {key.name && <span className="min-w-0 flex-1 truncate font-mono text-ui-xs text-qn-muted">{key.text}</span>}
                  </button>
                  <IconButton
                    label={hidden ? t('在栏中显示 {name}', { name: label }) : t('收进「⋯」菜单 {name}', { name: label })}
                    size="sm"
                    aria-pressed={hidden}
                    // 「已收起」常驻，便于一眼看出哪些键在「⋯」菜单里；其余悬停或聚焦时才出现，减少噪音。
                    className={cn(!hidden && !active && 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100')}
                    onClick={() => void saveTerminalShortcutBar(toggleTerminalKeyHidden(bar, key.id))}
                  >
                    {hidden ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
                  </IconButton>
                </li>
              )
            })}
          </ul>
        )}
      </div>
      <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col', !detail && 'max-sm:hidden')}>
        {!editing ? (
          <EmptyState className="m-auto">{bar.keys.length ? t('选择左侧的快捷键进行编辑，或点击 + 添加。') : t('点击 + 添加第一个终端快捷键。')}</EmptyState>
        ) : (
          <>
            <div className="flex shrink-0 items-center gap-1 px-5 pb-2 pt-1">
              <IconButton label={t('返回列表')} size="sm" className="-ml-1.5 sm:hidden" onClick={() => setDetail(false)}>
                <ArrowLeft size={14} aria-hidden />
              </IconButton>
              <h3 className="min-w-0 truncate text-ui-md font-medium text-qn-text">{selected === NEW ? t('添加终端快捷键') : draftLabel}</h3>
            </div>
            {pending && (
              <div role="alert" className="mx-5 mb-2 flex flex-wrap items-center gap-2 rounded-lg bg-qn-warn/12 px-3 py-2 text-ui-sm text-qn-text">
                <span className="min-w-0 flex-1">{t('「{name}」有未保存的修改。', { name: draftLabel })}</span>
                <button type="button" className="qn-button-subtle" onClick={() => setPending(null)}>{t('继续编辑')}</button>
                <button type="button" className="qn-button-subtle text-qn-danger" onClick={discard}>{t('放弃修改')}</button>
              </div>
            )}
            <TerminalKeyForm
              key={selected ?? ''}
              formId={formId}
              draft={draft}
              onChange={(patch) => {
                setDraft((current) => ({ ...current, ...patch }))
                setError(null)
              }}
              conflict={conflict}
              onSubmit={save}
            />
            <ErrorNote message={error} />
            <div className="flex shrink-0 items-center gap-2 border-t border-qn-border px-5 py-3">
              {item && (
                <button
                  type="button"
                  className={cn('qn-button-subtle', confirmDelete && 'text-qn-danger')}
                  aria-label={confirmDelete ? undefined : t('删除终端快捷键 {name}', { name: draftLabel })}
                  onBlur={() => setConfirmDelete(false)}
                  onClick={remove}
                >
                  {confirmDelete ? t('确认删除') : t('删除')}
                </button>
              )}
              <span className="flex-1" />
              {dirty && (
                <button type="button" className="qn-button-subtle" onClick={() => setDraft(terminalKeyDraft(item))}>{t('还原')}</button>
              )}
              <button type="submit" form={formId} className="qn-button disabled:opacity-40" disabled={!dirty || !valid || conflict !== null}>
                {selected === NEW ? t('添加') : t('保存')}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  )
}

function TerminalKeyForm({ formId, draft, onChange, conflict, onSubmit }: {
  formId: string
  draft: TerminalKeyDraft
  onChange: (patch: Partial<TerminalKeyDraft>) => void
  conflict: string | null
  onSubmit: () => void
}) {
  const [recording, setRecording] = useState(false)
  const multiline = /[\r\n]/.test(draft.text)

  return (
    <form id={formId} className="qn-scroll min-h-0 flex-1 space-y-3 overflow-y-auto px-5 pb-4 pt-1 text-ui" onSubmit={(event) => {
      event.preventDefault()
      onSubmit()
    }}>
      <label className="block text-qn-text">
        {t('按钮名称')}
        <input className="qn-input mt-1" value={draft.name} maxLength={TERMINAL_KEY_NAME_LIMIT} placeholder={t('留空时显示发送的文本')}
          onChange={(event) => onChange({ name: event.target.value })} />
      </label>
      <label className="block text-qn-text">
        {t('发送的文本')}
        <input className="qn-input mt-1 font-mono" value={draft.text} required maxLength={TERMINAL_KEY_TEXT_LIMIT}
          placeholder={t('例如 /compact 或 git status')} onChange={(event) => onChange({ text: event.target.value })} />
      </label>
      {multiline && <p className="text-ui-sm text-qn-danger">{t('只能发送一行文本。')}</p>}
      <Checkbox checked={draft.enter} onChange={(enter) => onChange({ enter })}>{t('发送后回车')}</Checkbox>
      <div className="text-qn-text">
        <span>{t('终端内快捷键（可选）')}</span>
        <div className="mt-1 flex items-center gap-2">
          <input
            className={cn('qn-input flex-1 font-mono', recording && 'ring-1 ring-qn-accent')}
            readOnly
            aria-label={t('终端内快捷键')}
            value={recording ? t('请按下组合键…') : draft.shortcut}
            placeholder={t('点击后按下组合键')}
            onFocus={() => setRecording(true)}
            onBlur={() => setRecording(false)}
            onKeyDown={(event) => {
              if (event.key === 'Tab') return
              if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) return
              event.preventDefault()
              event.stopPropagation()
              if ((event.key === 'Backspace' || event.key === 'Delete') && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
                onChange({ shortcut: '' })
                return
              }
              const combo = terminalShortcutFromEvent(event.nativeEvent)
              if (combo) onChange({ shortcut: combo })
            }}
          />
          {draft.shortcut && <button type="button" className="qn-button-subtle" onClick={() => onChange({ shortcut: '' })}>{t('清除')}</button>}
        </div>
        <p className="mt-1 text-ui-sm text-qn-muted">{t('需包含 Ctrl、Alt 或 {meta}，也可以单独用 F1–F12；只在终端获得焦点时生效。按 Backspace 清除。', {
          meta: window.qn?.platform === 'darwin' ? 'Cmd' : 'Win',
        })}</p>
        {conflict && <p className="mt-1 text-ui-sm text-qn-danger" role="alert">{conflict}</p>}
      </div>
    </form>
  )
}

