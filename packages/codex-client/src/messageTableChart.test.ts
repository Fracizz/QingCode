import { describe, expect, it } from 'vitest'
import {
  changeMessageTableChartLabel, createMessageTableChartData, messageTableChartMarker, messageTableChartView,
  parseMessageTableChartNumber, toggleMessageTableChartValue, type MessageTableChartSelection,
} from './messageTableChart'

function ready(data: ReturnType<typeof createMessageTableChartData>, selection: MessageTableChartSelection = { type: 'bar' }) {
  const view = messageTableChartView(data, selection)
  if (view.status !== 'ready') throw new Error('缺少图表数据')
  return view
}

function cartesian(data: ReturnType<typeof createMessageTableChartData>, selection?: MessageTableChartSelection) {
  const { plot } = ready(data, selection)
  if (plot.kind !== 'cartesian') throw new Error('缺少坐标图')
  return plot
}

const defaults = (headers: string[], rows: string[][]) => ready(createMessageTableChartData(headers, rows)).values

describe('Markdown 表格图表', () => {
  it.each([
    ['−1,200.25', -1200.25, ''],
    ['＋１，２３４．５％', 1234.5, '%'],
    ['€ 1\u202f234.50', 1234.5, '€'],
    ['-.25e2', -25, ''],
    ['0', 0, ''],
  ] as const)('解析 %s', (text, value, unit) => {
    expect(parseMessageTableChartNumber(text)).toEqual({ value, unit })
  })

  it.each(['', '—', '1e309', 'NaN', '1,23', '10-20', '2026-12-11', '12 ms', '$5%', '=1+1'])('忽略无效的 %s', (text) => {
    expect(parseMessageTableChartNumber(text)).toBeNull()
  })

  it('选择不同的类别和数值列，保留行序、重复类别及折线断点', () => {
    const data = createMessageTableChartData(['日期', '计数', '区域', '变化率', '混合量纲'], [
      ['十二月', '-4', '华东', '2%', '$5'],
      ['一月', '—', '华北', '3%', '¥8'],
      ['二月', '6', '华东', '-2%', '1'],
      ['三月', '0', '', '3%', '无'],
    ])
    const initial = messageTableChartView(data, { type: 'line' })
    expect(initial).toMatchObject({ status: 'ready', label: 0, values: [1], measures: [{ index: 1 }, { index: 3 }] })
    if (initial.status !== 'ready' || initial.plot.kind !== 'cartesian') throw new Error('缺少折线图数据')
    expect(initial.plot.series[0]!.path).toMatch(/^M[\d.]+ [\d.]+ {2}M[\d.]+ [\d.]+ L/)
    const marks = initial.plot.categories.map((category) => category.marks[0]!)
    expect(marks.map(({ value }) => value)).toEqual([-4, null, 6, 0])
    expect(marks[0]!.y).toBeGreaterThan(initial.plot.zero)
    expect(marks[2]!.y).toBeLessThan(initial.plot.zero)
    const changed = messageTableChartView(data, { type: 'bar', label: 2, values: [3] })
    expect(changed).toMatchObject({ status: 'ready', label: 2, values: [3], plot: {
      unit: '%', categories: [{ label: '华东' }, { label: '华北' }, { label: '华东' }, { label: '', row: 4 }],
    } })
  })

  it('纯数值表使用不同的列，列结构变化后恢复到可用选项', () => {
    const data = createMessageTableChartData(['年', '订单'], [['2025', '4'], ['2026', '6']])
    expect(messageTableChartView(data, { type: 'bar', label: 4, values: [0] })).toMatchObject({
      status: 'ready', label: 0, values: [1], labels: [0, 1], measures: [{ index: 1 }],
    })
    expect(messageTableChartView(data, { type: 'bar', label: 1, values: [1] })).toMatchObject({
      status: 'ready', label: 1, values: [0], measures: [{ index: 0 }],
    })
    expect(messageTableChartView(createMessageTableChartData(['名称', '描述'], [['甲', '乙']]), { type: 'bar' }))
      .toEqual({ status: 'noData' })
  })

  it('切换到原数值列作为类别后，返回原类别时保留用户当前看到的数值列', () => {
    const data = createMessageTableChartData(['名称', '数量', '比例'], [['甲', '5', '20%']])
    const changed = ready(data, changeMessageTableChartLabel(ready(data), 1))
    expect(changed).toMatchObject({ label: 1, values: [2] })
    const back = ready(data, changeMessageTableChartLabel(changed, 0))
    expect(back).toMatchObject({ label: 0, values: [2] })
  })

  it('默认对比同单位、量级相近的列，跳过年份、序号和单位不同的列', () => {
    expect(defaults(['地区', '收入', '成本', '利润率', '访问量'], [['甲', '120', '90', '25%', '98000']])).toEqual([1, 2])
    expect(defaults(['名称', '年份', '销量', '退货'], [['甲', '2025', '300', '40'], ['乙', '2025', '280', '35']])).toEqual([2, 3])
    expect(defaults(['#', '名称', '得分', '均分'], [['1', '甲', '80', '75'], ['2', '乙', '90', '75']])).toEqual([2, 3])
    expect(defaults(['名称', 'FY', '销量'], [['甲', '2024', '3'], ['乙', '2025', '4']])).toEqual([2])
    expect(defaults(['名称', '订单ID', '金额'], [['甲', '17', '30'], ['乙', '9', '40']])).toEqual([2])
    // 真实数量恰好连续时仍可默认选中。
    expect(defaults(['名称', '错误', '警告'], [['甲', '1', '3'], ['乙', '2', '5']])).toEqual([1, 2])
    expect(defaults(['名称', '年份'], [['甲', '2025']])).toEqual([1])
  })

  it('表头注明不同单位时不放到同一坐标轴', () => {
    const data = createMessageTableChartData(['接口', '平均（ms）', 'P99 (ms)', '内存(MB)', '请求(2025)', '请求(2026)'],
      [['登录', '20', '80', '50', '30', '40']])
    expect(ready(data).values).toEqual([1, 2])
    expect(ready(data).measures.map(({ sameUnit }) => sameUnit)).toEqual([true, true, false, false, false])
    expect(ready(data, toggleMessageTableChartValue(ready(data), 4)).values).toEqual([4])
    const requests = ready(data, { type: 'bar', values: [4] })
    expect(ready(data, toggleMessageTableChartValue(requests, 5)).values).toEqual([4, 5])
  })

  it('同名列用括号区分方案或统计口径时，不把字母和 min 当成单位', () => {
    const row = [['登录', '20', '30', '25']]
    expect(defaults(['接口', '方案 (A)', '方案 (B)', '方案 (C)'], row)).toEqual([1, 2, 3])
    expect(defaults(['接口', '延迟 (min)', '延迟 (avg)', '延迟 (max)'], row)).toEqual([1, 2, 3])
    // 单独出现或名称不同时仍按单位处理。
    expect(defaults(['接口', '电流 (A)', '电压 (V)', '功率 (W)'], row)).toEqual([1])
    expect(defaults(['接口', '耗时 (min)', '重试'], [['登录', '20', '30']])).toEqual([1])
    expect(defaults(['接口', '大小 (KB)', '大小 (MB)', '时间 (s)'], row)).toEqual([1])
  })

  it('增减列时同单位累加、不同单位替换，至少留一列且不超过上限', () => {
    const data = createMessageTableChartData(['名称', 'A', 'B', 'C', 'D', 'E', '占比'],
      [['甲', '10', '11', '12', '13', '14', '50%'], ['乙', '20', '21', '22', '23', '24', '40%']])
    const initial = ready(data)
    expect(initial.values).toEqual([1, 2, 3, 4])
    expect(initial.measures.find(({ index }) => index === 5)).toMatchObject({ selected: false, locked: true })
    expect(ready(data, toggleMessageTableChartValue(initial, 5)).values).toEqual([1, 2, 3, 4])
    const slots = (view: typeof initial) => view.plot.kind === 'cartesian' && view.plot.series.map(({ column, slot }) => [column, slot])
    const removed = ready(data, toggleMessageTableChartValue(initial, 1))
    // 去掉一列后，其余列保持原来的颜色和形状；新加的列用空出的一种。
    expect(slots(removed)).toEqual([[2, 1], [3, 2], [4, 3]])
    expect(slots(ready(data, toggleMessageTableChartValue(removed, 5)))).toEqual([[2, 1], [3, 2], [4, 3], [5, 0]])
    const percent = ready(data, toggleMessageTableChartValue(initial, 6))
    expect(percent.values).toEqual([6])
    expect(percent.plot).toMatchObject({ unit: '%' })
    expect(ready(data, toggleMessageTableChartValue(percent, 6)).values).toEqual([6])
    // 外部传入混合单位时也只保留首列所在的一组。
    expect(ready(data, { type: 'bar', values: [2, 6, 3] }).values).toEqual([2, 3])
  })

  it('饼图只用一列，切回后恢复多列', () => {
    const data = createMessageTableChartData(['名称', '收入', '成本', '占比'], [['甲', '3', '2', '60%'], ['乙', '1', '2', '40%']])
    const pie = ready(data, { type: 'pie' })
    expect(pie).toMatchObject({ values: [1, 2], pie: 1 })
    expect(pie.measures.map(({ selected, locked }) => [selected, locked])).toEqual([[true, false], [false, false], [false, false]])
    const selection = toggleMessageTableChartValue(pie, 3)
    expect(ready(data, selection)).toMatchObject({ values: [1, 2], pie: 3, plot: { kind: 'pie', slices: [{ text: '60%' }, { text: '40%' }] } })
    expect(ready(data, { ...selection, type: 'line' })).toMatchObject({ values: [1, 2], plot: { kind: 'cartesian' } })
  })

  it('多列共用刻度范围，缺失值留空并按行和值分别计数', () => {
    const data = createMessageTableChartData(['月份', '收入', '利润'], [['一月', '10', '-4'], ['二月', '—', '6'], ['三月', '—', ''], ['四月', '0', '2']])
    const view = ready(data)
    expect(view.missing).toEqual({ rows: 2, values: 3 })
    const plot = cartesian(data)
    expect(plot.ticks.map(({ value }) => value)).toEqual([-4, 0, 10])
    expect(plot.categories.map(({ marks }) => marks.map(({ y }) => y === null))).toEqual([[false, false], [true, false], [true, true], [false, false]])
    expect(plot.categories[3]!.marks[0]).toMatchObject({ value: 0, y: plot.zero })
    expect(plot.series[0]!.path.match(/M/g)).toHaveLength(2)
    expect(plot.series[1]!.path.match(/[ML]/g)).toEqual(['M', 'L', 'M'])
    expect(ready(data, { type: 'pie' }).missing).toEqual({ rows: 2, values: 2 })
  })

  it('多列柱子并排不重叠，保持最小宽度，列越多图越宽', () => {
    const rows = Array.from({ length: 20 }, (_, index) => [`第${index}组`, '10', '12', '14', '16'])
    const plot = cartesian(createMessageTableChartData(['名称', 'A', 'B', 'C', 'D'], rows))
    expect(plot.barWidth).toBeGreaterThanOrEqual(12)
    expect(plot.width).toBeGreaterThan(cartesian(createMessageTableChartData(['名称', 'A'], rows.map((row) => row.slice(0, 2)))).width)
    plot.categories.forEach((category) => {
      category.marks.forEach((mark, index) => {
        expect(mark.barX).toBeGreaterThanOrEqual(index ? category.marks[index - 1]!.barX + plot.barWidth + 1.99 : category.left)
      })
      expect(category.marks.at(-1)!.barX + plot.barWidth).toBeLessThan(category.left + plot.step)
    })
    expect(new Set([0, 1, 2, 3].map((slot) => messageTableChartMarker(slot, 6, 6, 4))).size).toBe(4)
  })

  it('饼图只绘制正值，按全部有效值计算比例', () => {
    const pie = (values: string[]) => messageTableChartView(
      createMessageTableChartData(['名称', '值'], values.map((value, index) => [String(index), value])), { type: 'pie' })
    expect(pie(['1', '3', '0', '—'])).toMatchObject({ plot: { kind: 'pie', slices: [
      { row: 1, fraction: 0.25 }, { row: 2, fraction: 0.75 },
    ] } })
    expect(pie(['2', '0'])).toMatchObject({ plot: { kind: 'pie', slices: [{ fraction: 1, path: null }] } })
    expect(pie(['1', '-2'])).toMatchObject({ plot: { kind: 'pieNegative' } })
    expect(pie(['0', '0'])).toMatchObject({ plot: { kind: 'pieEmpty' } })
    expect(pie(Array.from({ length: 12 }, () => '1'))).toMatchObject({ plot: { kind: 'pieTooMany', limit: 11 } })
  })

  it('最大量级的正负数和饼图总和不会产生溢出坐标', () => {
    const data = createMessageTableChartData(['名称', '值'], [['甲', '-1e308'], ['乙', '1e308']])
    expect(messageTableChartView(data, { type: 'bar' })).toMatchObject({
      plot: { categories: [{ marks: [{ y: 158 }] }, { marks: [{ y: 12 }] }], zero: 85 },
    })
    const positive = createMessageTableChartData(['名称', '值'], [['甲', '1e308'], ['乙', '1e308']])
    expect(messageTableChartView(positive, { type: 'pie' })).toMatchObject({ plot: { slices: [
      { fraction: 0.5, path: expect.not.stringContaining('NaN') }, { fraction: 0.5, path: expect.not.stringContaining('Infinity') },
    ] } })
    expect(messageTableChartView('tooManyRows', { type: 'bar' })).toEqual({ status: 'tooManyRows' })
  })
})
