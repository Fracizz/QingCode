import type { RefObject } from 'react'
import { Image as ImageIcon, ImageOff, MousePointer2, Plus, SquareDashedMousePointer, X } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { SettingsSendKey } from '../../../../shared/backendApi'
import { IconButton } from '../../components/ui'
import { annotationKeyAction, type PreviewNote } from './previewModel'

export type PreviewNotesProps = {
  notes: PreviewNote[]
  listRef: RefObject<HTMLOListElement | null>
  sendKey: SettingsSendKey
  canAttachScreenshot: boolean
  canPick: boolean
  canSubmit: boolean
  notice: string | null
  onChange: (id: string, patch: Partial<Pick<PreviewNote, 'comment' | 'includeScreenshot'>>) => void
  onRemove: (id: string) => void
  onRepick: (id: string) => void
  onPickMore: () => void
  onClear: () => void
  onSubmit: () => void
}

export function PreviewNotes({
  notes, listRef, sendKey, canAttachScreenshot, canPick, canSubmit, notice, onChange, onRemove, onRepick, onPickMore, onClear, onSubmit,
}: PreviewNotesProps) {
  const unfinished = notes.filter((note) => !note.comment.trim()).length
  return (
    <form aria-label={t('元素批注')} className="flex max-h-[45%] shrink-0 flex-col border-t border-qn-border" onSubmit={(event) => {
      event.preventDefault()
      onSubmit()
    }}>
      <div className="qn-scroll min-h-0 flex-1 overflow-auto px-3 py-2">
        <ol ref={listRef} className="mx-auto grid max-w-2xl gap-1.5">
          {notes.map((note, index) => {
            const capture = canAttachScreenshot ? note.selection.screenshot : undefined
            return (
              <li key={note.id} data-note-id={note.id} className="grid gap-1.5 rounded-lg border border-qn-border px-2 py-1.5">
                <div className="flex min-w-0 items-center gap-2">
                  {/* 编号与网页里的标记一致，方便对照位置。 */}
                  <span className="grid size-5 shrink-0 place-items-center rounded-full bg-qn-inset text-ui-xs font-semibold text-qn-text">
                    {index + 1}
                  </span>
                  <div className="grid h-8 w-12 shrink-0 place-items-center overflow-hidden rounded-md bg-qn-inset text-qn-muted">
                    {capture && note.includeScreenshot
                      ? <img src={capture} alt={t('元素截图')} className="size-full object-scale-down" />
                      : <MousePointer2 size={14} aria-hidden />}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-ui font-medium text-qn-text">{note.selection.text || t('元素批注')}</div>
                    <div className="truncate text-ui-sm text-qn-muted">
                      <code>{`<${note.selection.tag}>`}</code> · {note.selection.width} × {note.selection.height}
                    </div>
                  </div>
                  {/* 截图开关放在标题行，条目保持紧凑；缩略图随开关显示或隐藏。 */}
                  {capture && <IconButton size="sm" label={t('附上截图')} aria-pressed={note.includeScreenshot}
                    className={note.includeScreenshot ? 'text-qn-text' : undefined}
                    onClick={() => onChange(note.id, { includeScreenshot: !note.includeScreenshot })}>
                    {note.includeScreenshot ? <ImageIcon size={14} /> : <ImageOff size={14} />}
                  </IconButton>}
                  <IconButton size="sm" label={t('重新选取')} disabled={!canPick} onClick={() => onRepick(note.id)}>
                    <SquareDashedMousePointer size={14} />
                  </IconButton>
                  <IconButton size="sm" label={t('移除这处批注')} onClick={() => onRemove(note.id)}>
                    <X size={14} />
                  </IconButton>
                </div>
                <textarea rows={1} aria-label={t('第 {index} 处修改意见', { index: index + 1 })} placeholder={t('说明希望如何修改')}
                  className="qn-input block max-h-24 w-full resize-none [field-sizing:content] placeholder:text-qn-muted" value={note.comment}
                  onChange={(event) => onChange(note.id, { comment: event.target.value })}
                  onKeyDown={(event) => {
                    const action = annotationKeyAction(event, sendKey, event.nativeEvent.isComposing || event.keyCode === 229)
                    if (!action) return
                    event.preventDefault()
                    if (action === 'submit') {
                      if (!event.repeat) onSubmit()
                      return
                    }
                    const area = event.currentTarget
                    area.setRangeText('\n', area.selectionStart, area.selectionEnd, 'end')
                    onChange(note.id, { comment: area.value })
                  }} />
              </li>
            )
          })}
        </ol>
      </div>
      <div className="mx-auto grid w-full max-w-2xl gap-1.5 px-3 pb-2.5 pt-1">
        {notice && <p role="alert" className="text-ui-sm text-qn-warn">{notice}</p>}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <span className="text-ui-sm text-qn-muted">
            {unfinished
              ? t('共 {count} 处，{pending} 处未填写修改意见', { count: notes.length, pending: unfinished })
              : t('共 {count} 处', { count: notes.length })}
          </span>
          <div className="ml-auto flex max-w-full flex-wrap justify-end gap-1.5">
            <button type="button" disabled={!canPick} onClick={onPickMore}
              className="qn-press inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-ui-sm leading-5 text-qn-text hover:bg-qn-hover disabled:opacity-50">
              <Plus size={14} aria-hidden />{t('再标一处')}
            </button>
            <button type="button" onClick={onClear}
              className="qn-press rounded-lg px-2.5 py-1 text-ui-sm leading-5 text-qn-muted hover:bg-qn-hover hover:text-qn-text">
              {notes.length > 1 ? t('全部清除') : t('取消')}
            </button>
            <button type="submit" className="qn-button px-2.5 py-1 text-ui-sm" disabled={!canSubmit || unfinished > 0}>
              {t('添加到对话草稿')}
            </button>
          </div>
        </div>
      </div>
    </form>
  )
}
