import { describe, expect, it } from 'vitest'
import { modelPickerLabels } from './modelText'

describe('modelPickerLabels', () => {
  const opus = { model: 'opus', displayName: 'Opus' }

  it('显示模型名与强度', () => {
    expect(modelPickerLabels(opus, undefined, '中')).toEqual({ name: 'Opus', effort: '中', tooltip: 'Opus · 中' })
  })

  it('没有解析出模型时不显示残留强度', () => {
    const labels = modelPickerLabels(undefined, undefined, '中')
    expect(labels.effort).toBe('')
    expect(labels.tooltip).toBe(labels.name)
  })

  it('当前模型被隐藏时只显示通用名称', () => {
    const labels = modelPickerLabels(opus, ['opus'], '高')
    expect(labels.name).not.toBe('Opus')
    expect(labels.effort).toBe('高')
  })
})
