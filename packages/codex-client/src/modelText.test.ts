import { describe, expect, it } from 'vitest'
import { claudeModelName, modelPickerLabels } from './modelText'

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

describe('claudeModelName', () => {
  it('把完整模型 ID 转成简短名称，无法识别时原样返回', () => {
    expect(claudeModelName('claude-opus-5-5')).toBe('Opus 5.5')
    expect(claudeModelName('claude-sonnet-4-5-20250929')).toBe('Sonnet 4.5')
    expect(claudeModelName('claude-opus-5[1m]')).toBe('Opus 5 (1M)')
    expect(claudeModelName('Opus 5.5')).toBe('Opus 5.5')
    expect(claudeModelName('gpt-5.5')).toBe('gpt-5.5')
  })
})
