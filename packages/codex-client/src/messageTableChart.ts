const PIE_COLORS = [1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12]
export const MESSAGE_TABLE_CHART_MAX_ROWS = 100
export const messageTableChartTypes = ['bar', 'line', 'pie'] as const
export type MessageTableChartType = typeof messageTableChartTypes[number]
export type MessageTableChartSelection = { label?: number; value?: number; type: MessageTableChartType }

type ChartNumber = { value: number; unit: string }
type ChartPoint = { row: number; label: string; text: string; value: number | null }

export function parseMessageTableChartNumber(text: string): ChartNumber | null {
  const normalized = text.trim().replace(/[０-９＋－．，％＄]/gu, (char) =>
    String.fromCharCode(char.charCodeAt(0) - 0xfee0)).replace(/−/g, '-').replace(/￥/g, '¥')
  // 逗号和空格只按完整的千分位读取，避免把日期、范围和含单位的自由文本当成数值。
  const match = /^([+-]?)([$¥€£])?\s*((?:\d{1,3}(?:,\d{3})+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:\.\d+)?|\.\d+)(e[+-]?\d+)?\s*(%)?$/i.exec(normalized)
  if (!match || (match[2] && match[5])) return null
  const value = Number(match[1] + match[3]!.replace(/[, \u00a0\u202f]/g, '') + (match[4] ?? ''))
  return Number.isFinite(value) ? { value, unit: match[2] || match[5] || '' } : null
}

export function createMessageTableChartData(headers: string[], rows: string[][]) {
  return {
    headers,
    rows,
    numeric: headers.flatMap((_, index) => {
      const values = rows.map((row) => parseMessageTableChartNumber(row[index] ?? ''))
      const units = new Set(values.flatMap((number) => number ? [number.unit] : []))
      // 同一列出现不同货币或数值类型时，避免把它们放到同一个量纲下。
      if (units.size !== 1) return []
      return [{ index, values: values.map((number) => number?.value ?? null), unit: [...units][0]! }]
    }),
  }
}

export type MessageTableChartData = ReturnType<typeof createMessageTableChartData>

export function messageTableChartView(data: MessageTableChartData | 'tooManyRows' | null, selection: MessageTableChartSelection) {
  if (data === 'tooManyRows') return { status: 'tooManyRows' } as const
  if (!data || data.headers.length < 2 || !data.numeric.length) return { status: 'noData' } as const
  const defaultLabel = data.headers.findIndex((_, index) => !data.numeric.some((column) => column.index === index))
  const label = selection.label !== undefined && data.headers[selection.label] !== undefined
    && data.numeric.some((column) => column.index !== selection.label)
    ? selection.label : Math.max(0, defaultLabel)
  const measures = data.numeric.filter((column) => column.index !== label)
  const measure = measures.find((column) => column.index === selection.value) ?? measures[0]!
  const points: ChartPoint[] = data.rows.map((row, index) => ({
    row: index + 1, label: row[label]?.trim() ?? '', text: row[measure.index]?.trim() ?? '',
    value: measure.values[index] ?? null,
  }))
  return {
    status: 'ready', label, value: measure.index, missing: points.filter((point) => point.value === null).length,
    labels: data.headers.flatMap((_, index) => data.numeric.some((column) => column.index !== index) ? [index] : []),
    measures: measures.map((column) => column.index),
    plot: selection.type === 'pie' ? piePlot(points) : cartesianPlot(points, measure.unit),
  } as const
}

export type MessageTableChartView = ReturnType<typeof messageTableChartView>

export function changeMessageTableChartColumn(
  view: Pick<Extract<MessageTableChartView, { status: 'ready' }>, 'label' | 'value' | 'measures'>, type: MessageTableChartType,
  field: 'label' | 'value', index: number,
): MessageTableChartSelection {
  if (field === 'value') return { type, label: view.label, value: index }
  // 类别占用当前数值列时改用可用列，并保留界面实际显示的选择。
  const value = view.value === index ? view.measures.find((column) => column !== index) ?? view.label : view.value
  return { type, label: index, value }
}

function cartesianPlot(points: ChartPoint[], unit: string) {
  const values = points.flatMap(({ value }) => value === null ? [] : [value])
  const max = Math.max(0, ...values)
  const min = Math.min(0, ...values)
  // 先归一化，避免极大的正负数相减产生 Infinity。
  const scale = Math.max(Math.abs(min), max) || 1
  const top = max / scale
  const bottom = min / scale
  const y = (value: number) => 12 + (top - value / scale) / (top - bottom || 1) * 146
  const left = 72
  const width = Math.max(244, left + 6 + points.length * 60)
  const step = (width - left - 6) / points.length
  const labelLength = Math.floor((step - 4) / 11)
  const barWidth = Math.min(32, step * 0.64)
  const zero = max === 0 && min === 0 ? 158 : y(0)
  const marks = points.map((point, index) => ({
    ...point, x: left + (index + 0.5) * step,
    y: point.value === null ? null : point.value === 0 ? zero : y(point.value),
  }))
  // 缺值保留类别位置，并断开折线，以免把缺测画成零或连续趋势。
  const line = marks.map((mark, index) => mark.y === null ? ''
    : `${index > 0 && marks[index - 1]?.y !== null ? 'L' : 'M'}${mark.x} ${mark.y}`).join(' ')
  const ticks = max > 0 && min < 0 ? [min, 0, max] : [min, min / 2 + max / 2, max]
  return { kind: 'cartesian', width, left, labelLength, zero, barWidth, unit, marks, line,
    ticks: [...new Set(ticks)].map((value) => ({ value, y: value === 0 ? zero : y(value) })),
  } as const
}

function piePlot(points: ChartPoint[]) {
  if (points.some(({ value }) => value !== null && value < 0)) return { kind: 'pieNegative' } as const
  const positive = points.flatMap((point) => point.value !== null && point.value > 0
    ? [{ ...point, value: point.value }] : [])
  if (!positive.length) return { kind: 'pieEmpty' } as const
  if (positive.length > PIE_COLORS.length) return { kind: 'pieTooMany', limit: PIE_COLORS.length } as const
  const scale = Math.max(...positive.map(({ value }) => value))
  const total = positive.reduce((sum, { value }) => sum + value / scale, 0)
  const coordinate = (angle: number) => `${80 + 76 * Math.sin(angle)} ${80 - 76 * Math.cos(angle)}`
  let angle = 0
  return {
    kind: 'pie',
    slices: positive.map((point, index) => {
      const fraction = point.value / scale / total
      const start = angle
      angle += fraction * 2 * Math.PI
      return {
        ...point, fraction, color: `var(--color-qn-avatar-${PIE_COLORS[index]})`,
        path: fraction === 1 ? null : `M80 80 L${coordinate(start)} A76 76 0 ${fraction > 0.5 ? 1 : 0} 1 ${coordinate(angle)} Z`,
      }
    }),
  } as const
}
