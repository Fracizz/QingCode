import { t } from '@qn/codex-client'
import { CornerDownLeft } from 'lucide-react'
import { Dialog } from './ui'

export function mobileHistoryScope(desktopId: string, fingerprint: string | undefined, targetId: string, projectId: string | null) {
  return JSON.stringify([desktopId, fingerprint ?? null, targetId, projectId])
}

export function InputHistoryDialog({ entries, text, disabled, onClose, onFill }: {
  entries: readonly string[]
  text: string
  disabled: boolean
  onClose: () => void
  onFill: (value: string) => void
}) {
  return (
    <Dialog title={t('输入历史')} className="qn-input-history" onClose={onClose}>
      <p className="-mt-2 mb-3 text-sm text-qn-muted">{t('点按记录填入输入框')}</p>
      <ul className="qn-list-group divide-y divide-qn-divider" role="list">
        {entries.map((entry) => (
          <li key={entry}>
            <button type="button" className="qn-row qn-row-trigger qn-input-history-row px-3 py-3 text-sm leading-5 focus-visible:outline-offset-[-2px] disabled:opacity-50"
              disabled={disabled} onClick={() => {
                onClose()
                // 触屏主动选择历史时允许已有草稿，原正文及附件都留在原位。
                onFill(text ? `${text}\n\n${entry}` : entry)
              }}>
              <span className="line-clamp-2 min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere">{entry}</span>
              <CornerDownLeft size={16} className="shrink-0 text-qn-muted" aria-hidden />
            </button>
          </li>
        ))}
      </ul>
    </Dialog>
  )
}
