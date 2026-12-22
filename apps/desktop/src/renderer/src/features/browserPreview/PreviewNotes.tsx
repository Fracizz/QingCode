import { useRef, type RefObject } from 'react'
import { ChevronUp, Image as ImageIcon, ImageOff, MousePointer2, Plus, SquareDashed, SquareDashedMousePointer, X } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { SettingsSendKey } from '../../../../shared/backendApi'
import { IconButton } from '../../components/ui'
import { cn } from '../../lib/cn'
import { SEND_KEY_BINDINGS } from '../settings/settingsModel'
import { annotationKeyAction, type PreviewNote } from './previewModel'

export type PreviewNotesProps = {
  notes: PreviewNote[]
  // 当前展开编辑的一处；其余收成单行摘要，标下一处时自动收起。
  activeId: string | null
  listRef: RefObject<HTMLOListElement | null>
  sendKey: SettingsSendKey
  canAttachScreenshot: boolean
  canPick: boolean
  canSubmit: boolean
  notice: string | null
  onActivate: (id: string | null) => void
  onChange: (id: string, patch: Partial<Pick<PreviewNote, 'comment' | 'includeScreenshot'>>) => void
  onRemove: (id: string) => void
  onRepick: (note: PreviewNote) => void
  onPickMore: () => void
  onClear: () => void
  onSubmit: () => void
}

const badgeClass = 'grid size-5 shrink-0 place-items-center rounded-full bg-qn-inset text-ui-xs font-semibold text-qn-text'

export function PreviewNotes({
  notes, activeId, listRef, sendKey, canAttachScreenshot, canPick, canSubmit, notice,
  onActivate, onChange, onRemove, onRepick, onPickMore, onClear, onSubmit,
}: PreviewNotesProps) {
  const pickButton = useRef<HTMLButtonElement>(null)
  const submitButton = useRef<HTMLButtonElement>(null)
  const pending = notes.filter((note) => !note.comment.trim())
  const keys = SEND_KEY_BINDINGS[sendKey]

  // 收起当前处后把焦点交给下一步：都填好了就去提交，否则去再标一处。
  const collapse = () => {
    const next = canSubmit && !pending.length ? submitButton.current : pickButton.current
    if (next && !next.disabled) next.focus()
    onActivate(null)
  }
  // 还有未填写的就展开第一处让用户补上，全部填好才一次加入草稿。
  const submitAll = () => {
    if (pending[0]) onActivate(pending[0].id)
    else onSubmit()
  }

  return (
    <form aria-label={t('网页批注')} className="flex max-h-[45%] shrink-0 flex-col border-t border-qn-border" onSubmit={(event) => {
      event.preventDefault()
      onSubmit()
    }}>
      <div className="qn-scroll min-h-0 flex-1 overflow-auto px-3 py-2">
        <ol ref={listRef} className="mx-auto grid max-w-2xl gap-1">
          {notes.map((note, index) => {
            const { selection } = note
            const title = selection.region ? t('矩形区域') : selection.text || `<${selection.tag}>`
            const detail = selection.region ? `x=${selection.region.x}, y=${selection.region.y}` : `<${selection.tag}>`
            if (note.id !== activeId) {
              const comment = note.comment.trim()
              return (
                <li key={note.id} data-note-id={note.id} className="flex min-w-0 items-center gap-1 rounded-lg hover:bg-qn-hover">
                  {/* 收起的一处只留一行摘要，点击整行展开继续编辑。 */}
                  <button type="button" aria-expanded={false} onClick={() => onActivate(note.id)}
                    className="qn-press flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1 text-left text-ui-sm">
                    <span className={badgeClass}>{index + 1}</span>
                    <span className="max-w-[40%] shrink-0 truncate font-medium text-qn-text">{title}</span>
                    <span className={cn('min-w-0 flex-1 truncate', comment ? 'text-qn-muted' : 'text-qn-warn')}>
                      {comment || t('未填写修改意见')}
                    </span>
                  </button>
                  <IconButton size="sm" label={t('移除这处批注')} tooltipSide="bottom" onClick={() => onRemove(note.id)}>
                    <X size={14} />
                  </IconButton>
                </li>
              )
            }
            const capture = canAttachScreenshot ? note.selection.screenshot : undefined
            return (
              <li key={note.id} data-note-id={note.id} data-active="" className="grid gap-1.5 rounded-lg border border-qn-border px-2 py-1.5">
                <div className="flex min-w-0 items-center gap-2">
                  {/* 编号与网页里的标记一致，方便对照位置。 */}
                  <span className={badgeClass}>{index + 1}</span>
                  <div className="grid h-8 w-12 shrink-0 place-items-center overflow-hidden rounded-md bg-qn-inset text-qn-muted">
                    {capture && note.includeScreenshot
                      ? <img src={capture} alt={selection.region ? t('区域截图') : t('元素截图')} className="size-full object-scale-down" />
                      : selection.region ? <SquareDashed size={14} aria-hidden /> : <MousePointer2 size={14} aria-hidden />}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-ui font-medium text-qn-text">{title}</div>
                    <div className="truncate text-ui-sm text-qn-muted">
                      <code>{detail}</code> · {note.selection.width} × {note.selection.height}
                    </div>
                  </div>
                  {/* 提示向下展开，避开紧贴批注区上方的原生网页。 */}
                  {capture && <IconButton size="sm" label={t('附上截图')} tooltipSide="bottom" aria-pressed={note.includeScreenshot}
                    className={note.includeScreenshot ? 'text-qn-text' : undefined}
                    onClick={() => onChange(note.id, { includeScreenshot: !note.includeScreenshot })}>
                    {note.includeScreenshot ? <ImageIcon size={14} /> : <ImageOff size={14} />}
                  </IconButton>}
                  <IconButton size="sm" label={t('重新选取')} tooltipSide="bottom" disabled={!canPick} onClick={() => onRepick(note)}>
                    <SquareDashedMousePointer size={14} />
                  </IconButton>
                  <IconButton size="sm" label={t('移除这处批注')} tooltipSide="bottom" onClick={() => onRemove(note.id)}>
                    <X size={14} />
                  </IconButton>
                  <IconButton size="sm" label={t('收起这处批注')} tooltipSide="bottom" aria-expanded onClick={collapse}>
                    <ChevronUp size={14} />
                  </IconButton>
                </div>
                <textarea rows={1} aria-label={t('第 {index} 处修改意见', { index: index + 1 })} placeholder={t('说明希望如何修改')}
                  className="qn-input block max-h-24 w-full resize-none [field-sizing:content] placeholder:text-qn-muted" value={note.comment}
                  onChange={(event) => onChange(note.id, { comment: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                      event.preventDefault()
                      event.stopPropagation()
                      collapse()
                      return
                    }
                    const action = annotationKeyAction(event, sendKey, event.nativeEvent.isComposing || event.keyCode === 229)
                    if (!action) return
                    event.preventDefault()
                    if (action === 'confirm') {
                      if (!event.repeat) collapse()
                      return
                    }
                    if (action === 'submitAll') {
                      if (!event.repeat) submitAll()
                      return
                    }
                    const area = event.currentTarget
                    area.setRangeText('\n', area.selectionStart, area.selectionEnd, 'end')
                    onChange(note.id, { comment: area.value })
                  }} />
                <p className="text-right text-ui-xs text-qn-muted">
                  {t('{confirm} 收起这处 · {submit} 全部添加到草稿', { confirm: keys.send, submit: keys.alternate })}
                </p>
              </li>
            )
          })}
        </ol>
      </div>
      <div className="mx-auto grid w-full max-w-2xl gap-1.5 px-3 pb-2.5 pt-1">
        {notice && <p role="alert" className="text-ui-sm text-qn-warn">{notice}</p>}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <span className="text-ui-sm text-qn-muted">
            {pending.length
              ? t('共 {count} 处，{pending} 处未填写修改意见', { count: notes.length, pending: pending.length })
              : t('共 {count} 处', { count: notes.length })}
          </span>
          <div className="ml-auto flex max-w-full flex-wrap justify-end gap-1.5">
            <button ref={pickButton} type="button" disabled={!canPick} onClick={onPickMore}
              className="qn-press inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-ui-sm leading-5 text-qn-text hover:bg-qn-hover disabled:opacity-50">
              <Plus size={14} aria-hidden />{t('再标一处')}
            </button>
            <button type="button" onClick={onClear}
              className="qn-press rounded-lg px-2.5 py-1 text-ui-sm leading-5 text-qn-muted hover:bg-qn-hover hover:text-qn-text">
              {notes.length > 1 ? t('全部清除') : t('取消')}
            </button>
            <button ref={submitButton} type="submit" className="qn-button px-2.5 py-1 text-ui-sm" disabled={!canSubmit || pending.length > 0}>
              {t('添加到对话草稿')}
            </button>
          </div>
        </div>
      </div>
    </form>
  )
}
