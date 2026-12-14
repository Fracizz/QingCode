import { t } from '@qn/codex-client'
import { ArrowUpDown, Check, ChevronDown, Clock, RotateCw } from 'lucide-react'
import { useState } from 'react'
import { Button, Dialog, SheetAction } from './ui'

export function WorkspaceProjectSort({ recent, onChange, onApplyLatest }: {
  recent: boolean
  onChange: (recent: boolean) => void
  onApplyLatest?: () => void
}) {
  const [open, setOpen] = useState(false)
  const manualLabel = t('手动排序')
  const recentLabel = t('最近更新')
  const mode = recent ? recentLabel : manualLabel
  const label = onApplyLatest ? t('项目排序（{mode}，有新顺序）', { mode }) : t('项目排序（{mode}）', { mode })
  const options = [
    { recent: false, label: manualLabel, Icon: ArrowUpDown },
    { recent: true, label: recentLabel, Icon: Clock },
  ]

  return (
    <>
      <Button className="qn-workspace-sort" aria-label={label} aria-haspopup="dialog" aria-expanded={open}
        onClick={() => setOpen(true)}>
        <span className="qn-workspace-sort-icon" aria-hidden>
          <ArrowUpDown size={16} />
          {onApplyLatest && <span className="qn-workspace-sort-dot" />}
        </span>
        {mode}
        <ChevronDown size={14} className="shrink-0 text-qn-muted" aria-hidden />
      </Button>
      {open && (
        <Dialog title={t('项目排序')} onClose={() => setOpen(false)}>
          <div className="qn-sheet-actions qn-workspace-sort-options">
            {options.map(({ recent: value, label, Icon }) => (
              <button key={label} type="button" className="qn-sheet-action" aria-pressed={recent === value}
                onClick={() => {
                  if (recent !== value) onChange(value)
                  setOpen(false)
                }}>
                <span className="qn-sheet-action-icon"><Icon size={18} strokeWidth={1.75} aria-hidden /></span>
                <span className="qn-sheet-action-label flex-1">{label}</span>
                {recent === value && <Check size={18} className="shrink-0 text-qn-accent" aria-hidden />}
              </button>
            ))}
            {onApplyLatest && (
              <div className="qn-workspace-sort-apply">
                <SheetAction icon={RotateCw} onClick={() => {
                  onApplyLatest()
                  setOpen(false)
                }}>{t('应用最新顺序')}</SheetAction>
              </div>
            )}
          </div>
        </Dialog>
      )}
    </>
  )
}
