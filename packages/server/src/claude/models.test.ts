/** 模型/强度映射纯逻辑：静态别名、SDK 真实列表、覆盖项与差异。 */
import { describe, expect, it } from 'vitest'
import {
  CLAUDE_EFFORTS,
  NO_OVERRIDES,
  parseOverrides,
  queryOverrides,
  settingsDiff,
  staticModelList,
  supportedModelList,
  threadModelConfig,
} from './models'
import type { Json } from '../agentV2'

function data(list: Json | null): Json[] {
  return (list?.data ?? []) as Json[]
}

describe('静态别名列表', () => {
  it('内置版本加官方别名，形状为 v2 ModelListResponse/Model，且不声明 serviceTier', () => {
    const list = staticModelList()
    expect(list.nextCursor).toBeNull()
    const rows = data(list)
    expect(rows.map((row) => row.model)).toEqual([
      'default',
      'claude-opus-5-5',
      'claude-fable-5-2',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-fable-5-1',
      'claude-haiku-4-5-20251001',
      'claude-sonnet-5',
      'claude-opus-5',
      'claude-fable-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
      'sonnet',
      'opus',
      'haiku',
      'fable',
      'sonnet[1m]',
      'opusplan',
    ])
    expect(rows[0]).toMatchObject({
      id: 'default',
      displayName: '账号默认',
      isDefault: true,
      hidden: false,
      serviceTiers: [],
      defaultServiceTier: null,
      additionalSpeedTiers: [],
      supportsPersonality: false,
      inputModalities: ['text', 'image'],
    })
    for (const row of rows) {
      expect(row.aliasFallback).toBe(true)
      const id = String(row.model)
      if (!id.startsWith('claude-')) expect(String(row.description)).toContain('别名，由 Claude 自身配置解析')
      const efforts = id.includes('haiku-4-5') ? [] : CLAUDE_EFFORTS.filter((effort) => effort !== 'xhigh' || !id.endsWith('-4-6'))
      expect(row.supportedReasoningEfforts).toEqual(efforts.map((effort) => ({ reasoningEffort: effort, description: '' })))
      expect(row.defaultReasoningEffort).toBe(efforts.length ? 'medium' : null)
      expect(row.serviceTiers).toEqual([])
      // vendor Model 的必填字段都要在，字段缺失会让严格客户端解析失败。
      for (const field of ['upgrade', 'upgradeInfo', 'availabilityNux', 'modelSpecialty', 'multiAgentVersion', 'availableAccessPrograms']) {
        expect(row).toHaveProperty(field)
      }
    }
    expect(rows.filter((row) => row.isDefault === true)).toHaveLength(1)
  })

  it('目标机用过的新版本排在内置版本之前，已收录的不重复', () => {
    const rows = data(staticModelList(['claude-opus-6', 'claude-sonnet-5-5', 'claude-haiku-4-5']))
    expect(rows.slice(0, 4).map((row) => [row.model, row.displayName])).toEqual([
      ['default', '账号默认'],
      ['claude-opus-6', 'Opus 6'],
      ['claude-opus-5-5', 'Opus 5.5'],
      ['claude-fable-5-2', 'Fable 5.2'],
    ])
    expect(rows.filter((row) => row.displayName === 'Sonnet 5.5' || row.displayName === 'Haiku 4.5')).toHaveLength(2)
    expect(rows[1]).toMatchObject({ aliasFallback: true, isDefault: false, description: '目标机最近使用的版本' })
  })
})

describe('supportedModels() 结果映射', () => {
  it('value/展示文案/逐模型 effort 映射，默认项与别名 id 一致', () => {
    const list = supportedModelList([
      { displayName: '缺 value' },
      {
        value: 'default',
        displayName: 'Default',
        description: 'Opus 4.6',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'max', 'bogus'],
        supportsFastMode: true,
      },
      { value: 'haiku', displayName: 'Haiku', description: 'Fast', supportsEffort: false },
      { value: 'custom', displayName: 'Custom', supportsEffort: true },
    ])
    const rows = data(list)
    expect(rows).toHaveLength(3)
    expect(rows[0]).toMatchObject({
      model: 'default',
      displayName: 'Default',
      description: 'Opus 4.6',
      isDefault: true,
      defaultReasoningEffort: 'medium',
    })
    expect(rows[0]?.supportedReasoningEfforts).toEqual([
      { reasoningEffort: 'low', description: '' },
      { reasoningEffort: 'medium', description: '' },
      { reasoningEffort: 'high', description: '' },
      { reasoningEffort: 'max', description: '' },
    ])
    expect(rows[0]?.supportsFastMode).toBe(true)
    expect(rows[1]?.supportsFastMode).toBe(false)
    expect(rows[0]?.serviceTiers).toEqual([{ id: 'fast', name: 'Fast', description: '' }])
    expect(rows[1]?.serviceTiers).toEqual([])
    expect(rows[1]).toMatchObject({ model: 'haiku', isDefault: false, supportedReasoningEfforts: [], defaultReasoningEffort: null })
    expect((rows[2]?.supportedReasoningEfforts as unknown[]) ?? []).toHaveLength(CLAUDE_EFFORTS.length)
  })

  it('保留 SDK 的原始名称和别名，完整模型 ID 单独返回', () => {
    const rows = data(supportedModelList([
      { value: 'default', displayName: 'Default (recommended)', resolvedModel: 'claude-opus-5-5' },
      { value: 'opus', displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5' },
      { value: 'claude-fable-5-1', displayName: 'Fable 5.1' },
    ]))
    expect(rows.map(({ model, displayName, resolvedModel, isDefault }) => ({ model, displayName, resolvedModel, isDefault }))).toEqual([
      { model: 'default', displayName: 'Default (recommended)', resolvedModel: 'claude-opus-5-5', isDefault: true },
      { model: 'opus', displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5', isDefault: false },
      { model: 'claude-fable-5-1', displayName: 'Fable 5.1', resolvedModel: null, isDefault: false },
    ])
  })

  it('没有 default 时首项为默认；空表/坏数据返回 null 让调用方回退别名', () => {
    const rows = data(supportedModelList([null, { value: 'sonnet', displayName: 'Sonnet' }, { value: 'opus' }]))
    expect(rows).toHaveLength(2)
    expect(rows[0]?.isDefault).toBe(true)
    expect(rows[1]?.isDefault).toBe(false)
    expect(supportedModelList([])).toBeNull()
    expect(supportedModelList(null)).toBeNull()
    expect(supportedModelList([{ displayName: '无 value' }])).toBeNull()
  })
})

describe('turn/start 覆盖项', () => {
  it('default 别名 → 不覆盖；非法 effort 与其他 Agent 的 serviceTier 一律忽略', () => {
    expect(parseOverrides({ model: 'default', effort: 'high', serviceTier: 'priority' }, NO_OVERRIDES)).toEqual({
      model: null,
      effort: 'high',
    })
    expect(parseOverrides({ model: ' opus ', effort: 'bogus', serviceTier: null }, NO_OVERRIDES)).toEqual({
      model: 'opus',
      effort: null,
    })
    expect(parseOverrides({ serviceTier: 'fast' }, { model: 'opus', effort: 'low' })).toEqual({
      model: 'opus',
      effort: 'low',
      fastMode: true,
    })
    // 未给档位时沿用会话当前速度，null 恢复标准。
    const fast = { model: 'opus', effort: 'low', fastMode: true } as const
    expect(parseOverrides({}, fast)).toEqual(fast)
    expect(parseOverrides({ serviceTier: null }, fast)).toEqual({ model: 'opus', effort: 'low' })
    expect(parseOverrides({ model: null }, { model: 'sonnet', effort: 'low' })).toEqual({
      model: null,
      effort: 'low',
    })
  })

  it('只把非空覆盖项放进新 query 的 options', () => {
    expect(queryOverrides(NO_OVERRIDES)).toEqual({})
    expect(queryOverrides({ model: 'opus', effort: 'xhigh' })).toEqual({ model: 'opus', effort: 'xhigh' })
    expect(queryOverrides({ model: null, effort: null, fastMode: true })).toEqual({ settings: { fastMode: true } })
  })

  it('settingsDiff 只返回变化字段，null 表示恢复 Claude 自身默认', () => {
    expect(settingsDiff({ model: 'opus', effort: 'high' }, { model: 'opus', effort: 'high' })).toBeNull()
    expect(settingsDiff({ model: 'opus', effort: 'high' }, { model: null, effort: 'max' })).toEqual({
      model: null,
      effort: 'max',
    })
    expect(settingsDiff({ model: null, effort: null }, { model: 'sonnet', effort: null })).toEqual({ model: 'sonnet' })
    expect(settingsDiff(NO_OVERRIDES, { ...NO_OVERRIDES, fastMode: true })).toEqual({ fastMode: true })
    expect(settingsDiff({ ...NO_OVERRIDES, fastMode: true }, NO_OVERRIDES)).toEqual({ fastMode: false })
  })

  it('Thread 形状用 v2 的 model / reasoningEffort 字段名', () => {
    expect(threadModelConfig({ model: 'opus', effort: 'max' })).toEqual({ model: 'opus', reasoningEffort: 'max' })
    expect(threadModelConfig(NO_OVERRIDES)).toEqual({ model: null, reasoningEffort: null })
  })
})
