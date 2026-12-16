import { ChartColumn, Check, Copy, Download, Maximize2, X } from 'lucide-react'
import { Dialog } from 'radix-ui'
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { t } from '@qn/codex-client'
import { downloadTableCsv, messageTableText, readMessageTableChart } from '@qn/codex-client/browser/messageTable'
import { messageTableChartView } from '@qn/codex-client/src/messageTableChart'
import { copyText } from '../lib/clipboard'
import { DialogFrame } from './DialogFrame'
import { ImagePreviewGroup } from './ImagePreview'
import { MessageTableChart } from './MessageTableChart'
import { IconButton } from './ui'

export function MessageTable({ children }: { children: ReactNode }) {
  const table = useRef<HTMLTableElement>(null)
  const expand = useRef<HTMLButtonElement>(null)
  const feedbackTimer = useRef<number>(undefined)
  const [expanded, setExpanded] = useState(false)
  const [feedback, setFeedback] = useState<'copied' | 'copyError' | 'downloadError'>()
  const [chartOpen, setChartOpen] = useState(false)
  const [chartData, setChartData] = useState<ReturnType<typeof readMessageTableChart>>(null)
  const [selection, setSelection] = useState<Parameters<typeof messageTableChartView>[1]>({ type: 'bar' })
  const title = t('表格')
  const status = feedback === 'copied' ? t('已复制')
    : feedback === 'copyError' ? t('复制失败') : feedback === 'downloadError' ? t('下载失败') : ''

  useEffect(() => () => window.clearTimeout(feedbackTimer.current), [])
  // 流式 Markdown 更新时重新读取已提交的单元格。保留原表节点，供复制和 CSV 导出读取。
  useLayoutEffect(() => {
    if (chartOpen) setChartData(readMessageTableChart(table.current))
  }, [chartOpen, children])

  const chartView = chartOpen ? messageTableChartView(chartData, selection) : null
  const showPlot = chartView?.status === 'ready' && (chartView.plot.kind === 'cartesian' || chartView.plot.kind === 'pie')
  const chart = chartView && <MessageTableChart headers={chartData && chartData !== 'tooManyRows' ? chartData.headers : []}
    view={chartView} selection={selection} onChange={setSelection} />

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
    <IconButton label={t('图表')} aria-pressed={chartOpen} className="qn-table-chart-toggle"
      onClick={() => setChartOpen((open) => !open)}><ChartColumn size={15} aria-hidden /></IconButton>
    <IconButton label={t('复制表格')} onClick={(event) => void copy(event)}>
      {feedback === 'copied' ? <Check size={15} className="text-qn-ok" aria-hidden /> : <Copy size={15} aria-hidden />}
    </IconButton>
    <IconButton label={t('下载 CSV')} onClick={download}><Download size={15} aria-hidden /></IconButton>
  </>
  const feedbackLine = <div data-image-skip role="status" className={status && feedback !== 'copied'
    ? 'px-3 py-1 text-ui-sm text-qn-danger' : 'sr-only'}>{status}</div>

  return (
    <div className="qn-message-table">
      <div data-image-skip className="qn-message-table-toolbar">
        <span>{title}</span>
        <div className="flex items-center gap-0.5">
          {actions}
          <IconButton ref={expand} label={t('展开表格')} aria-haspopup="dialog"
            onClick={() => setExpanded(true)}><Maximize2 size={15} aria-hidden /></IconButton>
        </div>
      </div>
      {!expanded && feedbackLine}
      {chart}
      <div className="qn-message-table-scroll qn-scroll" hidden={showPlot} tabIndex={0} role="region" aria-label={title}>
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
          <div className="qn-table-preview-body">
            {chart}
            {!showPlot && <div className="qn-message-table-scroll qn-scroll qn-markdown min-w-0 text-ui" tabIndex={0} role="region" aria-label={title}>
              <ImagePreviewGroup><table>{children}</table></ImagePreviewGroup>
            </div>}
          </div>
        </DialogFrame>
      )}
    </div>
  )
}
