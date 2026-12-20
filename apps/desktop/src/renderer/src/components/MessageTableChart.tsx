import { ChevronDown } from 'lucide-react'
import { t } from '@qn/codex-client'
import { formatMessageTableChart } from '@qn/codex-client/browser/messageTable'
import {
  changeMessageTableChartLabel, MESSAGE_TABLE_CHART_MAX_SERIES, messageTableChartMarker, messageTableChartTypes,
  toggleMessageTableChartValue, type MessageTableChartSelection, type MessageTableChartType, type MessageTableChartView,
} from '@qn/codex-client/src/messageTableChart'
import { Menu, MenuCheckboxItem, MenuContent, MenuLabel, MenuTrigger, Select } from './primitives'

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
      <div data-image-skip className="qn-table-chart-settings">
        <div className="qn-segment qn-table-chart-types" role="group" aria-label={t('图表类型')}>
          {messageTableChartTypes.map((type) => (
            <button key={type} type="button" aria-pressed={selection.type === type}
              onClick={() => onChange({ ...selection, type })}>{chart.chartLabels[type]}</button>
          ))}
        </div>
        <label className="qn-table-chart-column">
          <span>{t('类别列')}</span>
          <Select aria-label={t('类别列')} value={String(chart.view.label)} options={chart.labelOptions}
            onValueChange={(value) => onChange(changeMessageTableChartLabel(chart.view, Number(value)))} />
        </label>
        <ValueColumns chart={chart} onToggle={(index) => onChange(toggleMessageTableChartValue(chart.view, index))} />
      </div>
      <ChartPlot plot={chart.plot} type={chart.view.type} title={chart.title} />
      {chart.missing && chart.plot.kind !== 'note' && <div className="qn-table-chart-note">{chart.missing}</div>}
    </div>
  )
}

function ValueColumns({ chart, onToggle }: { chart: Chart; onToggle: (index: number) => void }) {
  const { values, valueSummary, view } = chart
  if (view.type === 'pie' || values.length === 1) return (
    <label className="qn-table-chart-column">
      <span>{t('数值列')}</span>
      <Select aria-label={t('数值列')} value={String(values.find((value) => value.selected)!.index)}
        onValueChange={(value) => onToggle(Number(value))}
        options={values.map((value) => ({ value: String(value.index), label: value.label }))} />
    </label>
  )
  return (
    <div className="qn-table-chart-column">
      <span aria-hidden>{t('数值列')}</span>
      <Menu>
        <MenuTrigger aria-label={`${t('数值列')}: ${valueSummary}`}
          className="qn-select-trigger flex items-center justify-between gap-2 text-left">
          <span className="min-w-0 flex-1 truncate">{valueSummary}</span>
          <ChevronDown size={15} className="shrink-0 text-qn-muted" aria-hidden />
        </MenuTrigger>
        <MenuContent className="qn-scroll max-h-[min(320px,var(--radix-dropdown-menu-content-available-height))] min-w-[var(--radix-dropdown-menu-trigger-width)] max-w-80 overflow-y-auto">
          {values.map((value) => (
            <MenuCheckboxItem key={value.index} checked={value.selected} disabled={value.locked && !value.selected}
              onCheckedChange={() => onToggle(value.index)}
              hint={value.sameUnit ? undefined : t('单位不同，选中后替换')}>{value.label}</MenuCheckboxItem>
          ))}
          {values.some((value) => value.locked && !value.selected) && (
            <MenuLabel>{t('最多同时对比 {limit} 列。', { limit: MESSAGE_TABLE_CHART_MAX_SERIES })}</MenuLabel>
          )}
        </MenuContent>
      </Menu>
    </div>
  )
}

function ChartPlot({ plot, type, title }: { plot: Plot; type: MessageTableChartType; title: string }) {
  if (plot.kind === 'note') return <div className="qn-table-chart-note" role="status">{plot.text}</div>
  if (plot.kind === 'pie') return <PiePlot plot={plot} title={title} />
  const multiple = plot.series.length > 1
  return (
    <>
      {multiple && (
        <ul className="qn-table-chart-series">
          {plot.series.map((series) => (
            <li key={series.column}><SeriesMarker slot={series.slot} color={series.color} /><span>{series.label}</span></li>
          ))}
        </ul>
      )}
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
            aria-label={category.tooltip.replaceAll('\n', '; ')} data-qn-tip={category.tooltip}>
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
          ? <path key={row} d={path} fill={color} role="img" aria-label={`${label}: ${text}`}
            data-qn-tip={`${label}: ${text}`} />
          : <circle key={row} cx={80} cy={80} r={76} fill={color} role="img" aria-label={`${label}: ${text}`}
            data-qn-tip={`${label}: ${text}`} />)}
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
