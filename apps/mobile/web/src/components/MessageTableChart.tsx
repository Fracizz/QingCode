import { ChevronDown, Circle, CircleCheck, Square, SquareCheck } from 'lucide-react'
import { useState } from 'react'
import { t } from '@qn/codex-client'
import { formatMessageTableChart } from '@qn/codex-client/browser/messageTable'
import {
  changeMessageTableChartLabel, MESSAGE_TABLE_CHART_MAX_SERIES, messageTableChartMarker, messageTableChartTypes,
  toggleMessageTableChartValue, type MessageTableChartSelection, type MessageTableChartType, type MessageTableChartView,
} from '@qn/codex-client/src/messageTableChart'

type Chart = Extract<ReturnType<typeof formatMessageTableChart>, { status: 'ready' }>
type Plot = Chart['plot']

export function MessageTableChart({ headers, view, selection, onChange }: {
  headers: string[]
  view: MessageTableChartView
  selection: MessageTableChartSelection
  onChange: (selection: MessageTableChartSelection) => void
}) {
  const chart = formatMessageTableChart(headers, view)
  if (chart.status === 'note') return <div className="qn-table-chart-note" role="status">{chart.text}</div>

  return (
    <div className="qn-table-chart">
      <div className="qn-table-chart-settings">
        <div className="qn-segment qn-table-chart-types" role="group" aria-label={t('图表类型')}>
          {messageTableChartTypes.map((type) => (
            <button key={type} type="button" aria-pressed={selection.type === type}
              onClick={() => onChange({ ...selection, type })}>{chart.chartLabels[type]}</button>
          ))}
        </div>
        <label className="qn-table-chart-column">
          <span>{t('类别列')}</span>
          <ColumnSelect aria-label={t('类别列')} value={String(chart.view.label)} options={chart.labelOptions}
            onValueChange={(value) => onChange(changeMessageTableChartLabel(chart.view, Number(value)))} />
        </label>
        <ValueColumns chart={chart} onToggle={(index) => onChange(toggleMessageTableChartValue(chart.view, index))} />
      </div>
      <ChartPlot plot={chart.plot} type={chart.view.type} title={chart.title} />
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

/** 列直接平铺成可点的标签，一次点按就能增减，不用反复打开系统选择框。 */
function ValueColumns({ chart, onToggle }: { chart: Chart; onToggle: (index: number) => void }) {
  const { values, view } = chart
  const pie = view.type === 'pie'
  const [Unchecked, Checked] = pie ? [Circle, CircleCheck] : [Square, SquareCheck]
  return (
    <div className="qn-table-chart-column qn-table-chart-values" role="group" aria-label={t('数值列')}>
      <span aria-hidden>{t('数值列')}</span>
      <div className="qn-table-chart-options">
        {values.map((value) => {
          const Icon = value.selected ? Checked : Unchecked
          return (
            <button key={value.index} type="button" aria-pressed={value.selected} disabled={value.locked && !value.selected}
              onClick={() => onToggle(value.index)}>
              <Icon size={16} className="shrink-0" aria-hidden /><span>{value.label}</span>
            </button>
          )
        })}
      </div>
      {!pie && values.some((value) => !value.sameUnit) && <span>{t('单位不同的列会替换当前选择。')}</span>}
      {values.some((value) => value.locked && !value.selected) && (
        <span>{t('最多同时对比 {limit} 列。', { limit: MESSAGE_TABLE_CHART_MAX_SERIES })}</span>
      )}
    </div>
  )
}

function ChartPlot({ plot, type, title }: { plot: Plot; type: MessageTableChartType; title: string }) {
  const [activeRow, setActiveRow] = useState<number>()
  if (plot.kind === 'note') return <div className="qn-table-chart-note" role="status">{plot.text}</div>
  if (plot.kind === 'pie') return <PiePlot plot={plot} title={title} />
  const multiple = plot.series.length > 1
  const active = plot.categories.find((category) => category.row === activeRow)
  return (
    <>
      {/* 触屏没有悬停，点按某个类别后在图上方固定位置列出各列数值，不被手指挡住。 */}
      <div className="qn-table-chart-readout">
        <div>{active?.label ?? t('点按图表查看数值')}</div>
        <ul>
          {plot.series.map((series, index) => (
            <li key={series.column}>
              {multiple && <SeriesMarker slot={series.slot} color={series.color} />}
              <span>{series.label}</span>
              <span>{active && (active.marks[index]!.text || '—')}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="qn-message-table-scroll qn-table-chart-axes" tabIndex={0} role="region" aria-label={title}>
        <svg viewBox={`0 0 ${plot.width} 190`} style={{ minWidth: plot.width, maxWidth: Math.max(360, plot.width) }}
          role="group" aria-label={title}>
          {plot.ticks.map((tick) => <g key={tick.value}>
            <line x1={plot.left - 3} y1={tick.y} x2={plot.width - 6} y2={tick.y} className={tick.value === 0 ? 'qn-table-chart-zero' : undefined} />
            <text x={plot.left - 7} y={tick.y} textAnchor="end" dominantBaseline="middle">{tick.text}</text>
          </g>)}
          {type === 'line' && plot.series.map((series) => (
            <path key={series.column} className="qn-table-chart-line" d={series.path} stroke={series.color} />
          ))}
          {plot.categories.map((category) => <g key={category.row} className="qn-table-chart-category" role="img"
            aria-label={category.tooltip.replaceAll('\n', '; ')}
            data-active={category === active || undefined} onClick={() => setActiveRow(category.row)}>
            <rect className="qn-table-chart-hit" x={category.left} y={0} width={plot.step} height={190} />
            {category.marks.map((mark, index) => {
              if (mark.y === null) return null
              const { color } = plot.series[index]!
              if (type === 'line') return <path key={mark.column} className="qn-table-chart-point" fill={color}
                d={messageTableChartMarker(mark.slot, category.x, mark.y, 3.5)} />
              return <g key={mark.column} fill={color}>
                <rect className="qn-table-chart-bar" x={mark.barX} y={Math.min(plot.zero, mark.y)} width={plot.barWidth}
                  height={Math.max(1, Math.abs(plot.zero - mark.y))} />
                {/* 柱子底部重复图例形状；缺值不画，与数值为零区分。 */}
                {multiple && <path d={messageTableChartMarker(mark.slot, mark.barX + plot.barWidth / 2, 167, 3)} />}
              </g>
            })}
            <text x={category.x} y={multiple ? 183 : 178} textAnchor="middle">{category.shortLabel}</text>
          </g>)}
        </svg>
      </div>
    </>
  )
}

function PiePlot({ plot, title }: { plot: Extract<Plot, { kind: 'pie' }>; title: string }) {
  return (
    <div className="qn-table-chart-pie">
      <svg viewBox="0 0 160 160" role="group" aria-label={title}>
        {plot.slices.map(({ row, path, color, label, text }) => path
          ? <path key={row} d={path} fill={color} role="img" aria-label={`${label}: ${text}`} />
          : <circle key={row} cx={80} cy={80} r={76} fill={color} role="img" aria-label={`${label}: ${text}`} />)}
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

/** 形状与颜色一起标识列，色觉障碍或黑白打印时仍能对应。 */
function SeriesMarker({ slot, color }: { slot: number; color: string }) {
  return (
    <svg className="qn-table-chart-marker" viewBox="0 0 12 12" aria-hidden>
      <path d={messageTableChartMarker(slot, 6, 6, 4)} fill={color} />
    </svg>
  )
}
