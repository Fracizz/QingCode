import { describe, expect, it } from 'vitest'
import {
  changeMessageTableChartColumn, createMessageTableChartData, messageTableChartView, parseMessageTableChartNumber,
} from './messageTableChart'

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
    expect(initial).toMatchObject({ status: 'ready', label: 0, value: 1, measures: [1, 3] })
    if (initial.status !== 'ready' || initial.plot.kind !== 'cartesian') throw new Error('缺少折线图数据')
    expect(initial.plot.line).toMatch(/^M[\d.]+ [\d.]+ {2}M[\d.]+ [\d.]+ L/)
    expect(initial.plot.marks.map(({ value }) => value)).toEqual([-4, null, 6, 0])
    expect(initial.plot.marks[0]!.y).toBeGreaterThan(initial.plot.zero)
    expect(initial.plot.marks[2]!.y).toBeLessThan(initial.plot.zero)
    const changed = messageTableChartView(data, { type: 'bar', label: 2, value: 3 })
    expect(changed).toMatchObject({ status: 'ready', label: 2, value: 3, plot: {
      unit: '%', marks: [{ label: '华东' }, { label: '华北' }, { label: '华东' }, { label: '', row: 4 }],
    } })
  })

  it('纯数值表使用不同的列，列结构变化后恢复到可用选项', () => {
    const data = createMessageTableChartData(['年', '订单'], [['2025', '4'], ['2026', '6']])
    expect(messageTableChartView(data, { type: 'bar', label: 4, value: 0 })).toMatchObject({
      status: 'ready', label: 0, value: 1, labels: [0, 1], measures: [1],
    })
    expect(messageTableChartView(data, { type: 'bar', label: 1, value: 1 })).toMatchObject({
      status: 'ready', label: 1, value: 0, measures: [0],
    })
    expect(messageTableChartView(createMessageTableChartData(['名称', '描述'], [['甲', '乙']]), { type: 'bar' }))
      .toEqual({ status: 'noData' })
  })

  it('切换到原数值列作为类别后，返回原类别时保留用户当前看到的数值列', () => {
    const data = createMessageTableChartData(['名称', '数量', '比例'], [['甲', '5', '20%']])
    const initial = messageTableChartView(data, { type: 'bar' })
    if (initial.status !== 'ready') throw new Error('缺少图表数据')
    const changed = messageTableChartView(data, changeMessageTableChartColumn(initial, 'bar', 'label', 1))
    expect(changed).toMatchObject({ label: 1, value: 2 })
    if (changed.status !== 'ready') throw new Error('缺少图表数据')
    const back = messageTableChartView(data, changeMessageTableChartColumn(changed, 'bar', 'label', 0))
    expect(back).toMatchObject({ label: 0, value: 2 })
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
      plot: { marks: [{ y: 158 }, { y: 12 }], zero: 85 },
    })
    const positive = createMessageTableChartData(['名称', '值'], [['甲', '1e308'], ['乙', '1e308']])
    expect(messageTableChartView(positive, { type: 'pie' })).toMatchObject({ plot: { slices: [
      { fraction: 0.5, path: expect.not.stringContaining('NaN') }, { fraction: 0.5, path: expect.not.stringContaining('Infinity') },
    ] } })
    expect(messageTableChartView('tooManyRows', { type: 'bar' })).toEqual({ status: 'tooManyRows' })
  })
})
