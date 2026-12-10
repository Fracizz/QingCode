import { Check, Copy, Download, Maximize2, X } from 'lucide-react'
import { Dialog } from 'radix-ui'
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { t } from '@qn/codex-client'
import { downloadTableCsv, messageTableText } from '@qn/codex-client/browser/messageTable'
import { copyText } from '../lib/clipboard'
import { DialogFrame } from './DialogFrame'
import { ImagePreviewGroup } from './ImagePreview'
import { IconButton } from './ui'

export function MessageTable({ children }: { children: ReactNode }) {
  const table = useRef<HTMLTableElement>(null)
  const expand = useRef<HTMLButtonElement>(null)
  const feedbackTimer = useRef<number>(undefined)
  const [expanded, setExpanded] = useState(false)
  const [feedback, setFeedback] = useState<'copied' | 'copyError' | 'downloadError'>()
  const title = t('表格')
  const status = feedback === 'copied' ? t('已复制')
    : feedback === 'copyError' ? t('复制失败') : feedback === 'downloadError' ? t('下载失败') : ''

  useEffect(() => () => window.clearTimeout(feedbackTimer.current), [])

  const showFeedback = (value: typeof feedback) => {
    window.clearTimeout(feedbackTimer.current)
    setFeedback(value)
    feedbackTimer.current = window.setTimeout(() => setFeedback(undefined), 1800)
  }

  const copy = async (event: MouseEvent<HTMLButtonElement>) => {
    if (!table.current) return
    const ok = await copyText(messageTableText(table.current, 'tsv'), event.currentTarget)
    showFeedback(ok ? 'copied' : 'copyError')
  }

  const download = (event: MouseEvent<HTMLButtonElement>) => {
    if (!table.current) return
    try {
      downloadTableCsv(messageTableText(table.current, 'csv'), event.currentTarget)
    } catch {
      showFeedback('downloadError')
    }
  }

  const actions = <>
    <IconButton label={t('复制表格')} onClick={(event) => void copy(event)}>
      {feedback === 'copied' ? <Check size={15} className="text-qn-ok" aria-hidden /> : <Copy size={15} aria-hidden />}
    </IconButton>
    <IconButton label={t('下载 CSV')} onClick={download}><Download size={15} aria-hidden /></IconButton>
  </>
  const feedbackLine = <div role="status" className={status && feedback !== 'copied'
    ? 'px-3 py-1 text-ui-sm text-qn-danger' : 'sr-only'}>{status}</div>

  return (
    <div className="qn-message-table">
      <div className="qn-message-table-toolbar">
        <span>{title}</span>
        <div className="flex items-center gap-0.5">
          {actions}
          <IconButton ref={expand} label={t('展开表格')} aria-haspopup="dialog"
            onClick={() => setExpanded(true)}><Maximize2 size={15} aria-hidden /></IconButton>
        </div>
      </div>
      {!expanded && feedbackLine}
      <div className="qn-message-table-scroll qn-scroll" tabIndex={0} role="region" aria-label={title}>
        <table ref={table}>{children}</table>
      </div>
      {expanded && (
        <DialogFrame onClose={() => setExpanded(false)}
          overlayClassName="qn-overlay grid place-items-center p-6"
          className="qn-dialog max-h-[calc(100dvh-80px)] w-full max-w-6xl text-qn-text"
          onCloseAutoFocus={(event) => { event.preventDefault(); expand.current?.focus({ preventScroll: true }) }}>
          <div className="qn-message-table-toolbar">
            <Dialog.Title className="text-ui-lg font-semibold text-qn-text">{title}</Dialog.Title>
            <div className="flex items-center gap-0.5">
              {actions}
              <Dialog.Close asChild>
                <IconButton label={t('关闭')} tooltip={false}><X size={16} aria-hidden /></IconButton>
              </Dialog.Close>
            </div>
          </div>
          {feedbackLine}
          <div className="qn-message-table-scroll qn-scroll qn-markdown min-w-0 text-ui" tabIndex={0} role="region" aria-label={title}>
            <ImagePreviewGroup><table>{children}</table></ImagePreviewGroup>
          </div>
        </DialogFrame>
      )}
    </div>
  )
}
