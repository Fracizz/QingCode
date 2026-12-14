import { t } from '@qn/codex-client'
import { ArrowUpDown, Check, Clock, RotateCw } from 'lucide-react'
import { useState } from 'react'
import { Dialog } from './ui'

export function WorkspaceProjectSort({ recent, onChange, onApplyLatest }: {
  recent: boolean
  onChange: (recent: boolean) => void
  onApplyLatest?: () => void
}) {
  const [open, setOpen] = useState(false)
  const manualLabel = t('手动排序')
  const recentLabel = t('最近更新')
  const mode = recent ? recentLabel : manualLabel
  const label = onApplyLatest ? t('应用最新顺序') : t('项目排序（{mode}）', { mode })
  const SortIcon = onApplyLatest ? RotateCw : ArrowUpDown
  const options = [
    { recent: false, label: manualLabel, Icon: ArrowUpDown },
    { recent: true, label: recentLabel, Icon: Clock },
  ]

  return (
    <>
      <button type="button" className="qn-workspace-sort" aria-label={label}
        aria-haspopup={onApplyLatest && !open ? undefined : 'dialog'}
        aria-expanded={onApplyLatest && !open ? undefined : open}
        onClick={onApplyLatest ?? (() => setOpen(true))}>
        <span>{mode}</span>
        <span className="qn-workspace-sort-icon" data-pending={!!onApplyLatest} aria-hidden>
          <SortIcon size={16} />
          {onApplyLatest && <span className="qn-workspace-sort-dot" />}
        </span>
      </button>
      {open && (
        <Dialog title={t('项目排序')} className="qn-workspace-sort-dialog" onClose={() => setOpen(false)}>
          <div className="qn-workspace-sort-options">
            {options.map(({ recent: value, label, Icon }) => (
              <button key={label} type="button" className="qn-sheet-action qn-workspace-sort-option" aria-pressed={recent === value}
                onClick={() => {
                  if (recent !== value) onChange(value)
                  setOpen(false)
                }}>
                <span className="qn-sheet-action-icon"><Icon size={16} aria-hidden /></span>
                <span className="qn-sheet-action-label flex-1">{label}</span>
                {recent === value && <span className="qn-workspace-sort-check" aria-hidden><Check size={14} /></span>}
              </button>
            ))}
          </div>
        </Dialog>
      )}
    </>
  )
}
