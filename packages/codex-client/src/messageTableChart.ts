const PIE_COLORS = [1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12]
export const MESSAGE_TABLE_CHART_MAX_ROWS = 100
export const messageTableChartTypes = ['bar', 'line', 'pie'] as const
export type MessageTableChartType = typeof messageTableChartTypes[number]
/** values 与 pie 分开保存，从饼图切回时恢复原来的多列。 */
export type MessageTableChartSelection = { label?: number; values?: number[]; pie?: number; type: MessageTableChartType }

/** 同图最多几列：再多一列，配色在三套主题和色觉障碍下就难以两两分辨。 */
export const MESSAGE_TABLE_CHART_MAX_SERIES = 4
const MAX_SCALE_RATIO = 10
const MIN_BAR_WIDTH = 12
const BAR_GAP = 2
const CATEGORY_GAP = 16

type ChartNumber = { value: number; unit: string }
type ChartColumn = { index: number; values: (number | null)[]; unit: string; group: string; ordinal: boolean }
type ChartPoint = { row: number; label: string; text: string; value: number | null }

// 表头括号里的常见单位。其他括号内容多为年份、环境等说明，不参与分组。
const HEADER_UNIT = /[（(\[]\s*(%|‰|ns|[uμµ]s|ms|s|sec|min|h|hr|b|[kmgt]i?b|[kmg]i?b\/s|qps|tps|rps|[kmg]?hz|mm|cm|m|km|g|kg|t|w|kw|kwh|v|a|℃|°c|毫秒|秒|分钟|小时|天|元|万元|亿元|美元|万|亿|个|次|人|件|条|台|份)\s*[)）\]]\s*$/i
// 「方案 (A)」「方案 (B)」里的字母是编号，「延迟 (min)」「延迟 (max)」里的 min 是最小值，都不是单位。
const HEADER_TAG = /^(.*?)\s*[（(\[]\s*([^()（）[\]]+?)\s*[)）\]]\s*$/
const LABEL_TAGS = [/^[A-Z]$/, /^(?:min|max|avg|mean|median|p\d+)$/i]
const ORDINAL_HEADER = /^(?:#|no\.?|index|idx|rank|year|month|day|week|quarter|date|序号|编号|行号|排名|名次|(?:财|会计)?年[份度]?|月份?|日期?|天|季度|周次?|星期)$|(?:编号|序号|(?<![a-z])id)$/i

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
      const unit = [...units][0]!
      const column: ChartColumn = {
        index, unit, values: values.map((number) => number?.value ?? null),
        group: unit || headerUnit(headers, index),
        ordinal: false,
      }
      column.ordinal = !unit && isOrdinalColumn(headers[index] ?? '', column)
      return [column]
    }),
  }
}

/** 同名的其他列带着同类的不同标记时，这一列括号里的内容是区分用的标记。 */
function headerUnit(headers: string[], index: number): string {
  const header = headers[index] ?? ''
  const unit = HEADER_UNIT.exec(header)?.[1]
  if (!unit) return ''
  const name = HEADER_TAG.exec(header)?.[1]
  const tags = LABEL_TAGS.find((pattern) => pattern.test(unit))
  const label = tags && headers.some((other) => {
    const match = HEADER_TAG.exec(other)
    return match?.[1] === name && match?.[2] !== unit && tags.test(match?.[2] ?? '')
  })
  return label ? '' : unit.toLowerCase()
}

/** 年份、序号等列能画出来，但默认选中没有意义，还会压扁真正的数值。 */
function isOrdinalColumn(header: string, { index, values }: ChartColumn): boolean {
  const name = header.trim()
  if (ORDINAL_HEADER.test(name)) return true
  const numbers = values.flatMap((value) => value === null ? [] : [value])
  if (numbers.length < 2 || !numbers.every(Number.isInteger)) return false
  const step = numbers[1]! - numbers[0]!
  if (Math.abs(step) !== 1 || numbers.some((value, i) => i > 0 && value - numbers[i - 1]! !== step)) return false
  if (numbers.every((value) => value >= 1900 && value <= 2100)) return true
  // 从 0 或 1 连续递增也可能是真实数量，只在首列或没有列名时当作序号。
  return step === 1 && (numbers[0] === 0 || numbers[0] === 1) && (index === 0 || !name)
}

/** 默认取首个数值列，再带上与它同单位、量级相近的列。 */
export function defaultMessageTableChartValues(columns: readonly ChartColumn[]): number[] {
  const first = columns.find((column) => !column.ordinal) ?? columns[0]
  if (!first) return []
  const scale = (column: ChartColumn) => Math.max(0, ...column.values.map((value) => Math.abs(value ?? 0)))
  const chosen = [first]
  let [min, max] = [scale(first) || Infinity, scale(first)]
  for (const column of columns) {
    if (chosen.length >= MESSAGE_TABLE_CHART_MAX_SERIES) break
    if (column === first || column.ordinal || column.group !== first.group) continue
    const size = scale(column)
    const nextMin = Math.min(min, size || Infinity)
    const nextMax = Math.max(max, size)
    if (nextMax / nextMin > MAX_SCALE_RATIO) continue
    chosen.push(column)
    min = nextMin
    max = nextMax
  }
  return chosen.map((column) => column.index).sort((a, b) => a - b)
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
  const find = (index: number | undefined) => measures.find((column) => column.index === index)
  const picked = selection.values?.flatMap((index) => find(index) ?? []) ?? []
  // 流式更新可能改变列的单位，重新核对后只留能同图比较的列。
  const same = picked.filter((column) => column.group === picked[0]!.group).slice(0, MESSAGE_TABLE_CHART_MAX_SERIES)
  const values = same.length ? same.map((column) => column.index).sort((a, b) => a - b) : defaultMessageTableChartValues(measures)
  const pie = find(selection.pie)?.index ?? values[0]!
  const type = selection.type
  const plotted = (type === 'pie' ? [pie] : values).map((index) => find(index)!)
  const group = plotted[0]!.group
  const points = (column: ChartColumn): ChartPoint[] => data.rows.map((row, index) => ({
    row: index + 1, label: row[label]?.trim() ?? '', text: row[column.index]?.trim() ?? '',
    value: column.values[index] ?? null,
  }))
  const gaps = data.rows.map((_, row) => plotted.filter((column) => (column.values[row] ?? null) === null).length)
  return {
    status: 'ready', type, label, values, pie,
    missing: { rows: gaps.filter((count) => count > 0).length, values: gaps.reduce((sum, count) => sum + count, 0) },
    labels: data.headers.flatMap((_, index) => data.numeric.some((column) => column.index !== index) ? [index] : []),
    measures: measures.map((column) => {
      const selected = plotted.includes(column)
      return {
        index: column.index, selected, sameUnit: column.group === group,
        /** 至少保留一列；同单位的列到上限后不能再加，单位不同的列仍可替换当前这组。 */
        locked: type !== 'pie' && (selected ? plotted.length === 1
          : column.group === group && plotted.length >= MESSAGE_TABLE_CHART_MAX_SERIES),
      }
    }),
    plot: type === 'pie' ? piePlot(points(plotted[0]!))
      : cartesianPlot(plotted.map((column, index) => ({
        column: column.index, slot: seriesSlots(measures, plotted)[index]!, points: points(column),
      })), plotted[0]!.unit),
  } as const
}

export type MessageTableChartView = ReturnType<typeof messageTableChartView>
type ReadyView = Extract<MessageTableChartView, { status: 'ready' }>

/** 颜色跟着列走：按列在同单位列中的位置取色，增减其他列时已有的列不换色。 */
function seriesSlots(measures: readonly ChartColumn[], plotted: readonly ChartColumn[]): number[] {
  const peers = measures.filter((column) => column.group === plotted[0]!.group)
  const used = new Set<number>()
  const slots = plotted.map((column) => {
    const slot = peers.indexOf(column) % MESSAGE_TABLE_CHART_MAX_SERIES
    if (used.has(slot)) return -1
    used.add(slot)
    return slot
  })
  return slots.map((slot) => {
    if (slot >= 0) return slot
    const free = Array.from({ length: MESSAGE_TABLE_CHART_MAX_SERIES }, (_, index) => index).find((index) => !used.has(index))!
    used.add(free)
    return free
  })
}

export function changeMessageTableChartLabel(view: ReadyView, index: number): MessageTableChartSelection {
  // 类别占用当前数值列时改用可用列，并保留界面实际显示的选择。
  const values = view.values.filter((column) => column !== index)
  return {
    type: view.type, label: index,
    ...(values.length ? { values } : {}),
    ...(view.type === 'pie' && view.pie !== index ? { pie: view.pie } : {}),
  }
}

export function toggleMessageTableChartValue(view: ReadyView, index: number): MessageTableChartSelection {
  const { type, label, values } = view
  if (type === 'pie') return { type, label, values: [...values], pie: index }
  const measure = view.measures.find((column) => column.index === index)
  if (!measure || measure.locked) return { type, label, values: [...values] }
  if (measure.selected) return { type, label, values: values.filter((column) => column !== index) }
  return { type, label, values: measure.sameUnit ? [...values, index].sort((a, b) => a - b) : [index] }
}

/** 各列的标记形状，与颜色一起区分列；size 为半宽。 */
export function messageTableChartMarker(slot: number, x: number, y: number, size: number): string {
  if (slot === 1) return `M${x - size} ${y - size}h${2 * size}v${2 * size}h${-2 * size}Z`
  if (slot === 2) return `M${x} ${y - size * 1.3}L${x + size * 1.3} ${y}L${x} ${y + size * 1.3}L${x - size * 1.3} ${y}Z`
  if (slot === 3) return `M${x} ${y - size * 1.2}L${x + size * 1.2} ${y + size}H${x - size * 1.2}Z`
  return `M${x - size} ${y}a${size} ${size} 0 1 0 ${2 * size} 0a${size} ${size} 0 1 0 ${-2 * size} 0Z`
}

function cartesianPlot(series: { column: number; slot: number; points: ChartPoint[] }[], unit: string) {
  const values = series.flatMap(({ points }) => points.flatMap(({ value }) => value === null ? [] : [value]))
  const max = Math.max(0, ...values)
  const min = Math.min(0, ...values)
  // 先归一化，避免极大的正负数相减产生 Infinity。
  const scale = Math.max(Math.abs(min), max) || 1
  const top = max / scale
  const bottom = min / scale
  const y = (value: number) => 12 + (top - value / scale) / (top - bottom || 1) * 146
  const count = series.length
  const rows = series[0]!.points
  const left = 72
  // 列数多时加宽每个类别，由横向滚动容纳，柱子不会细到看不清。
  const minStep = Math.max(60, count * MIN_BAR_WIDTH + (count - 1) * BAR_GAP + CATEGORY_GAP)
  const width = Math.max(244, left + 6 + rows.length * minStep)
  const step = (width - left - 6) / rows.length
  const labelLength = Math.floor((step - 4) / 11)
  const barWidth = count === 1 ? Math.min(32, step * 0.64)
    : Math.min(24, (step - CATEGORY_GAP - (count - 1) * BAR_GAP) / count)
  const groupWidth = count * barWidth + (count - 1) * BAR_GAP
  const zero = max === 0 && min === 0 ? 158 : y(0)
  const categories = rows.map(({ row, label }, index) => {
    const x = left + (index + 0.5) * step
    return {
      row, label, x, left: left + index * step,
      marks: series.map(({ column, slot, points }, position) => {
        const { text, value } = points[index]!
        return {
          column, slot, text, value, barX: x - groupWidth / 2 + position * (barWidth + BAR_GAP),
          y: value === null ? null : value === 0 ? zero : y(value),
        }
      }),
    }
  })
  // 缺值保留类别位置，并断开折线，以免把缺测画成零或连续趋势。
  const lines = series.map(({ column, slot }, position) => ({
    column, slot, path: categories.map(({ x, marks }, index) => {
      const at = marks[position]!.y
      return at === null ? '' : `${index > 0 && categories[index - 1]!.marks[position]!.y !== null ? 'L' : 'M'}${x} ${at}`
    }).join(' '),
  }))
  const ticks = max > 0 && min < 0 ? [min, 0, max] : [min, min / 2 + max / 2, max]
  return { kind: 'cartesian', width, left, step, labelLength, zero, barWidth, unit, categories, series: lines,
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
