import { Check, Copy, Download, Maximize2 } from 'lucide-react'
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { t } from '@qn/codex-client'
import { downloadTableCsv, messageTableText } from '@qn/codex-client/browser/messageTable'
import { callDevice } from '../client'
import { copyWithFeedback } from '../clipboard'
import { getWindowNativePort, NativeRequestError } from '../native'
import { toast } from '../toast'
import { ImagePreviewGroup } from './ImageThumbnail'
import { Button, Dialog } from './ui'

export function MessageTable({ children }: { children: ReactNode }) {
  const table = useRef<HTMLTableElement>(null)
  const copyTimer = useRef<number>(undefined)
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)
  const [saving, setSaving] = useState(false)
  const title = t('表格')

  useEffect(() => () => window.clearTimeout(copyTimer.current), [])

  const copy = async (event: MouseEvent<HTMLButtonElement>) => {
    if (!table.current) return
    const ok = await copyWithFeedback(messageTableText(table.current, 'tsv'), { from: event.currentTarget })
    if (!ok) return
    window.clearTimeout(copyTimer.current)
    setCopied(true)
    copyTimer.current = window.setTimeout(() => setCopied(false), 1400)
  }

  const download = async (event: MouseEvent<HTMLButtonElement>) => {
    if (!table.current) return
    const csv = messageTableText(table.current, 'csv')
    try {
      if (getWindowNativePort()) {
        setSaving(true)
        // 系统保存界面可等候用户选择，沿用原生选择器自己的超时。
        if (await callDevice<boolean>('table.saveCsv', { csv }, 0)) {
          toast(t('已保存表格'), { tone: 'ok' })
        }
      } else {
        downloadTableCsv(csv, event.currentTarget)
      }
    } catch (error) {
      toast(error instanceof NativeRequestError && error.code !== 'unsupported' ? error.message : t('下载失败'), { tone: 'error' })
    } finally {
      setSaving(false)
    }
  }

  const actions = <div className="flex shrink-0 items-center text-qn-muted">
    <Button variant="ghost" className="qn-header-icon" aria-label={t('复制表格')} onClick={(event) => void copy(event)}>
      {copied ? <Check size={17} className="text-qn-ok" aria-hidden /> : <Copy size={17} aria-hidden />}
    </Button>
    <Button variant="ghost" className="qn-header-icon" aria-label={t('下载 CSV')} disabled={saving}
      onClick={(event) => void download(event)}><Download size={17} aria-hidden /></Button>
  </div>

  return (
    <div className="qn-message-table">
      <div className="qn-message-table-toolbar">
        <span>{title}</span>
        <div className="flex items-center text-qn-muted">
          {actions}
          <Button variant="ghost" className="qn-header-icon" aria-label={t('展开表格')} aria-haspopup="dialog"
            onClick={() => setExpanded(true)}><Maximize2 size={17} aria-hidden /></Button>
        </div>
      </div>
      <div className="qn-message-table-scroll" tabIndex={0} role="region" aria-label={title}>
        <table ref={table}>{children}</table>
      </div>
      {expanded && (
        <Dialog title={title} placement="full" className="qn-table-preview" headerActions={actions} onClose={() => setExpanded(false)}>
          <div className="qn-message-table qn-message-table-scroll min-w-0" tabIndex={0} role="region" aria-label={title}>
            <ImagePreviewGroup><table>{children}</table></ImagePreviewGroup>
          </div>
        </Dialog>
      )}
    </div>
  )
}
