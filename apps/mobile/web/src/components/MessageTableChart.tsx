import { t } from '@qn/codex-client'
import { formatMessageTableChart } from '@qn/codex-client/browser/messageTable'
import {
  changeMessageTableChartColumn, messageTableChartTypes,
  type MessageTableChartSelection, type MessageTableChartType, type MessageTableChartView,
} from '@qn/codex-client/src/messageTableChart'
import { ChevronDown } from 'lucide-react'

type Plot = Extract<ReturnType<typeof formatMessageTableChart>, { status: 'ready' }>['plot']

export function MessageTableChart({ headers, view, selection, onChange }: {
  headers: string[]
  view: MessageTableChartView
  selection: MessageTableChartSelection
  onChange: (selection: MessageTableChartSelection) => void
}) {
  const chart = formatMessageTableChart(headers, view, selection.type)
  if (chart.status === 'note') return <div className="qn-table-chart-note" role="status">{chart.text}</div>

  const change = (field: 'label' | 'value', value: string) => {
    onChange(changeMessageTableChartColumn(chart, selection.type, field, Number(value)))
  }

  return (
    <div className="qn-table-chart">
      <div className="qn-table-chart-settings">
        <div className="qn-segment qn-table-chart-types" role="group" aria-label={t('图表类型')}>
          {messageTableChartTypes.map((type) => (
            <button key={type} type="button" aria-pressed={selection.type === type}
              onClick={() => onChange({ type, label: chart.label, value: chart.value })}>{chart.chartLabels[type]}</button>
          ))}
        </div>
        <label className="qn-table-chart-column">
          <span>{t('类别列')}</span>
          <ColumnSelect aria-label={t('类别列')} value={String(chart.label)}
            onValueChange={(value) => change('label', value)} options={chart.labelOptions} />
        </label>
        <label className="qn-table-chart-column">
          <span>{t('数值列')}</span>
          <ColumnSelect aria-label={t('数值列')} value={String(chart.value)}
            onValueChange={(value) => change('value', value)} options={chart.valueOptions} />
        </label>
      </div>
      <ChartPlot plot={chart.plot} type={selection.type} title={chart.title} />
      {chart.missing && chart.plot.kind !== 'note' && <div className="qn-table-chart-note">{chart.missing}</div>}
    </div>
  )
}

function ColumnSelect({ 'aria-label': label, value, onValueChange, options }: {
  'aria-label': string
  value: string
  onValueChange: (value: string) => void
  options: { value: string; label: string }[]
}) {
  return (
    <span className="qn-table-chart-select">
      <select aria-label={label} value={value} onChange={(event) => onValueChange(event.currentTarget.value)}>
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
      <ChevronDown size={15} aria-hidden />
    </span>
  )
}

function ChartPlot({ plot, type, title }: { plot: Plot; type: MessageTableChartType; title: string }) {
  if (plot.kind === 'note') return <div className="qn-table-chart-note" role="status">{plot.text}</div>
  if (plot.kind === 'pie') {
    return (
      <div className="qn-table-chart-pie">
        <svg viewBox="0 0 160 160" role="img" aria-label={title}>
          {plot.slices.map(({ row, path, color, label, text }) => path
            ? <path key={row} d={path} fill={color}><title>{label}: {text}</title></path>
            : <circle key={row} cx={80} cy={80} r={76} fill={color}><title>{label}: {text}</title></circle>)}
        </svg>
        <ul className="qn-table-chart-legend">
          {plot.slices.map(({ row, color, label, text, percentage }) => (
            <li key={row}>
              <span className="qn-table-chart-swatch" style={{ backgroundColor: color }} aria-hidden />
              <span>{label}</span>
              <span>{text} · {percentage}</span>
            </li>
          ))}
        </ul>
      </div>
    )
  }

  return (
    <div className="qn-message-table-scroll qn-table-chart-axes" tabIndex={0} role="region" aria-label={title}>
      <svg viewBox={`0 0 ${plot.width} 190`} style={{ minWidth: plot.width, maxWidth: Math.max(360, plot.width) }}
        role="img" aria-label={title}>
        {plot.ticks.map((tick) => <g key={tick.value}>
          <line x1={plot.left - 3} y1={tick.y} x2={plot.width - 6} y2={tick.y} className={tick.value === 0 ? 'qn-table-chart-zero' : undefined} />
          <text x={plot.left - 7} y={tick.y} textAnchor="end" dominantBaseline="middle">{tick.text}</text>
        </g>)}
        {type === 'line' && <path className="qn-table-chart-line" d={plot.line} />}
        {plot.marks.map((mark) => <g key={mark.row}>
          <title>{mark.tooltip}</title>
          {mark.y !== null && (type === 'bar'
            ? <rect x={mark.x - plot.barWidth / 2} y={Math.min(plot.zero, mark.y)} width={plot.barWidth}
              height={Math.max(1, Math.abs(plot.zero - mark.y))} />
            : <circle cx={mark.x} cy={mark.y} r={3} />)}
          <text x={mark.x} y={178} textAnchor="middle">{mark.shortLabel}</text>
        </g>)}
      </svg>
    </div>
  )
}
