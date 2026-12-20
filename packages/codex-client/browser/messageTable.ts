import { getLocale, t } from '../../protocol/src/i18n'
import {
  createMessageTableChartData, MESSAGE_TABLE_CHART_MAX_ROWS, type MessageTableChartView,
} from '../src/messageTableChart'

function cellText(node: Node): string {
  if (node instanceof HTMLImageElement) return node.alt
  if (node instanceof HTMLBRElement) return '\n'
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  return Array.from(node.childNodes, cellText).join('')
}

function spreadsheetCell(value: string): string {
  // 表格内容来自消息，保护粘贴或打开 CSV 时可能被解释成公式的文本。
  if (/^[\s\uFEFF]*[=+@\-]/u.test(value) && !/^[+-]\d+(?:\.\d+)?$/.test(value)) return "'" + value
  return value
}

export function messageTableText(table: HTMLTableElement, format: 'tsv' | 'csv'): string {
  const delimiter = format === 'csv' ? ',' : '\t'
  const rows = Array.from(table.rows, (row) => Array.from(row.cells, (cell) => {
    const value = spreadsheetCell(cellText(cell))
    if (format === 'tsv') return value.replace(/[\t\r\n]+/g, ' ')
    return /[",\r\n]|^\s|\s$/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value
  }).join(delimiter)).join(format === 'csv' ? '\r\n' : '\n')
  // Excel 通过 BOM 识别包含中文的 UTF-8 CSV。
  return format === 'csv' ? '\uFEFF' + rows : rows
}

export function readMessageTableChart(table: HTMLTableElement | null) {
  const header = table?.tHead?.rows[0]
  if (!table || !header) return null
  const bodyRows = table.rows.length - (table.tHead?.rows.length ?? 0) - (table.tFoot?.rows.length ?? 0)
  if (bodyRows > MESSAGE_TABLE_CHART_MAX_ROWS) return 'tooManyRows' as const
  const rowText = (row: HTMLTableRowElement) => Array.from(row.cells, cellText)
  const rows = Array.from(table.tBodies).flatMap((body) => Array.from(body.rows, rowText))
  return createMessageTableChartData(rowText(header), rows)
}

export function formatMessageTableChart(headers: string[], view: MessageTableChartView) {
  if (view.status !== 'ready') {
    return { status: 'note', text: view.status === 'tooManyRows'
      ? t('图表最多支持 {limit} 行。', { limit: MESSAGE_TABLE_CHART_MAX_ROWS })
      : t('表格需要一列类别和一列可绘制的数值。') } as const
  }
  const chartLabels = { bar: t('柱状图'), line: t('折线图'), pie: t('饼图') }
  const columnName = (index: number) => headers[index]?.trim() || t('第 {number} 列', { number: index + 1 })
  const values = view.measures.map((measure) => ({ ...measure, label: columnName(measure.index) }))
  const selected = values.filter((value) => value.selected)
  const valueSummary = selected.map((value) => value.label).join(', ')
  const { missing } = view
  return {
    status: 'ready', chartLabels, view, values, valueSummary,
    labelOptions: view.labels.map((index) => ({ value: String(index), label: columnName(index) })),
    title: `${chartLabels[view.type]} · ${columnName(view.label)} / ${valueSummary}`,
    plot: formatMessageTablePlot(view.plot, columnName),
    missing: missing.rows > 0 && (selected.length === 1 ? t('有 {count} 行的值无法绘制。', { count: missing.rows })
      : t('有 {rows} 行共 {count} 个值无法绘制。', { rows: missing.rows, count: missing.values })),
  } as const
}

function formatMessageTablePlot(
  plot: Extract<MessageTableChartView, { status: 'ready' }>['plot'], columnName: (index: number) => string,
) {
  const locale = getLocale() === 'zh' ? 'zh-CN' : 'en'
  const rowName = (point: { label: string; row: number }) => point.label || t('第 {number} 行', { number: point.row })
  if (plot.kind === 'pie') {
    const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 })
    return { ...plot, slices: plot.slices.map((slice) => ({
      ...slice, label: rowName(slice), percentage: percent.format(slice.fraction),
    })) }
  }
  if (plot.kind !== 'cartesian') {
    return { kind: 'note', text: plot.kind === 'pieNegative' ? t('饼图无法显示负数，请切换柱状图或折线图。')
      : plot.kind === 'pieEmpty' ? t('饼图至少需要一个大于零的值。')
        : t('饼图最多支持 {limit} 个正值，请切换柱状图或折线图。', { limit: plot.limit }) } as const
  }
  const format = new Intl.NumberFormat(locale, { notation: 'compact', maximumSignificantDigits: 3 })
  const tickText = (value: number) => {
    const number = value && (Math.abs(value) < 0.001 || Math.abs(value) >= 1e15)
      ? value.toExponential(1) : format.format(value)
    return plot.unit === '%' ? `${number}%` : plot.unit + number
  }
  return {
    ...plot,
    ticks: plot.ticks.map((tick) => ({ ...tick, text: tickText(tick.value) })),
    series: plot.series.map((series) => ({ ...series, label: columnName(series.column), color: `var(--qn-chart-${series.slot + 1})` })),
    categories: plot.categories.map((category) => {
      const label = rowName(category)
      const chars = [...label]
      const tail = Math.floor((plot.labelLength - 1) / 2)
      return {
        ...category, label,
        shortLabel: chars.length > plot.labelLength
          ? `${chars.slice(0, plot.labelLength - tail - 1).join('')}…${chars.slice(-tail).join('')}` : label,
        // 提示逐列一行，缺值的列也列出来，避免看起来像漏了一列。
        tooltip: [label, ...category.marks.map((mark) => `${columnName(mark.column)}: ${mark.text || '—'}`)].join('\n'),
      }
    }),
  }
}

export function downloadTableCsv(csv: string, from: HTMLElement): void {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = 'table.csv'
  // 原生模态框打开后，框外的元素无法响应操作。
  const container = from.closest('dialog[open], [role="dialog"]') ?? document.body
  container.appendChild(anchor)
  try {
    anchor.click()
  } finally {
    anchor.remove()
    // 浏览器处理下载点击后再释放 URL。
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}
