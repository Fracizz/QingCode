import { describe, expect, it } from 'vitest'
import {
  contextUsage,
  effortHint,
  effortLabel,
  effortTooltip,
  filterModels,
  localizeModelDescription,
  formatTokens,
  parsePrefs,
  resolveSelection,
  toModelOptions,
  triggerLabel,
  turnOverrides,
  type ModelOption,
} from './models'

const raw = [
  {
    id: 'sol',
    model: 'gpt-sol',
    displayName: '6.2 Sol',
    description: 'Fast, go-to model',
    hidden: false,
    isDefault: true,
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: '' },
      { reasoningEffort: 'medium', description: '' },
    ],
    defaultReasoningEffort: 'medium',
    serviceTiers: [],
  },
  {
    id: 'astra',
    model: 'gpt-astra',
    displayName: '6.2 Astra',
    description: 'Most capable',
    hidden: false,
    isDefault: false,
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: '' },
      { reasoningEffort: 'high', description: '' },
      { reasoningEffort: 'xhigh', description: '' },
    ],
    defaultReasoningEffort: 'high',
    serviceTiers: [{ id: 'priority', name: 'Fast', description: '' }],
  },
  { id: 'old', model: 'gpt-old', displayName: 'Old', description: 'legacy', hidden: true },
  { broken: true },
]

const models: ModelOption[] = toModelOptions(raw)

describe('toModelOptions', () => {
  it('丢弃坏条目并映射字段', () => {
    expect(models.map((m) => m.model)).toEqual(['gpt-sol', 'gpt-astra', 'gpt-old'])
    expect(models[1]!.efforts.map((e) => e.value)).toEqual(['low', 'high', 'xhigh'])
    expect(toModelOptions(null)).toEqual([])
  })
})

describe('filterModels', () => {
  it('空查询隐藏 hidden 模型，搜索时可找到', () => {
    expect(filterModels(models, '').map((m) => m.id)).toEqual(['sol', 'astra'])
    expect(filterModels(models, 'legacy').map((m) => m.id)).toEqual(['old'])
    expect(filterModels(models, 'ASTRA').map((m) => m.id)).toEqual(['astra'])
  })

  it('可按解析后的完整 ID 搜索 Claude 别名，展示 SDK 名称', () => {
    const claude = toModelOptions([{ model: 'opus', displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5' }])
    expect(filterModels(claude, 'claude-opus-5-5')).toMatchObject([{ model: 'opus', displayName: 'Opus 5.5' }])
  })

  it('从旧 Claude Server 的显示名复原别名标签并保留 ID 搜索', () => {
    const raw = { model: 'sonnet', displayName: 'claude-sonnet-5-5 (Sonnet 5.5)' }
    const claude = toModelOptions([raw], 'claude')
    expect(filterModels(claude, 'claude-sonnet-5-5')).toMatchObject([{ model: 'sonnet', displayName: 'Sonnet 5.5' }])
    expect(toModelOptions([raw], 'pi')).toMatchObject([raw])
    expect(toModelOptions([{ ...raw, resolvedModel: null }], 'claude')).toMatchObject([raw])
  })

  it('Claude 的 default 统一显示本地名称，避免 SDK 英文名与中文档位混排', () => {
    const legacy = toModelOptions([{ model: 'default', displayName: 'claude-opus-5-5 (Default (recommended))' }], 'claude')
    expect(filterModels(legacy, 'claude-opus-5-5')).toMatchObject([{ model: 'default', displayName: '账号默认' }])
    const current = toModelOptions([{ model: 'default', displayName: 'Default (recommended)', resolvedModel: 'claude-opus-5-5' }], 'claude')
    expect(current).toMatchObject([{ displayName: '账号默认', resolvedModel: 'claude-opus-5-5' }])
    expect(toModelOptions([{ model: 'default', displayName: 'Default' }], 'pi')).toMatchObject([{ displayName: 'Default' }])
  })
})

describe('effortLabel / serviceTiers', () => {
  it('常见强度用中文短标签，未知档位首字母大写', () => {
    expect(effortLabel('medium')).toBe('中')
    expect(effortLabel('xhigh')).toBe('超高')
    expect(effortLabel('turbo')).toBe('Turbo')
    expect(effortLabel(null)).toBe('')
  })

  it('强度说明用中文，未知档位回落原文', () => {
    expect(effortHint('high', 'Deeper reasoning')).toMatch(/复杂问题/)
    expect(effortHint('turbo', 'Turbo mode')).toBe('Turbo mode')
  })

  it('强度悬浮提示保留英文原值，没有说明时只显示档位', () => {
    expect(effortTooltip('xhigh')).toBe('xhigh · 推理非常深入，耗时更长')
    expect(effortTooltip('turbo')).toBe('turbo')
  })

  it('模型说明中文化', () => {
    expect(localizeModelDescription('Fast, go-to model for coding and everyday work.')).toBe('速度快，日常编码与常规工作的首选')
    expect(localizeModelDescription('Our most capable model for complex coding and professional work.')).toBe('能力最强，适合复杂编码与专业工作')
    expect(localizeModelDescription('A smaller, cost-efficient model')).toMatch(/轻量/)
    expect(localizeModelDescription('已是中文')).toBe('已是中文')
    expect(localizeModelDescription('Something else entirely')).toBe('Something else entirely')
    expect(localizeModelDescription('')).toBe('')
  })

  it('识别加速档位', () => {
    expect(models[1]?.serviceTiers[0]?.id).toBe('priority')
    expect(models[0]?.serviceTiers).toEqual([])
  })
})

describe('resolveSelection', () => {
  it('无偏好时用默认模型与默认强度', () => {
    const s = resolveSelection(models, { model: null, effort: null, serviceTier: null })
    expect(s.model?.id).toBe('sol')
    expect(s.effort).toBe('medium')
    expect(triggerLabel(s)).toBe('6.2 Sol · 中')
  })

  it('强度不被支持时回落到模型默认', () => {
    const s = resolveSelection(models, { model: 'gpt-sol', effort: 'xhigh', serviceTier: 'priority' })
    expect(s.effort).toBe('medium')
    expect(s.serviceTier).toBeNull()
  })

  it('偏好模型下线时回落默认', () => {
    expect(resolveSelection(models, { model: 'gone', effort: null, serviceTier: null }).model?.id).toBe('sol')
  })

  it('生成 turn/start 覆盖项', () => {
    const s = resolveSelection(models, { model: 'gpt-astra', effort: 'xhigh', serviceTier: 'priority' })
    expect(turnOverrides(s)).toEqual({ model: 'gpt-astra', effort: 'xhigh', serviceTier: 'priority' })
    const slow = resolveSelection(models, { model: 'gpt-astra', effort: null, serviceTier: null })
    expect(turnOverrides(slow)).toEqual({ model: 'gpt-astra', effort: 'high', serviceTier: null })
    expect(turnOverrides(resolveSelection([], { model: null, effort: null, serviceTier: null }))).toEqual({})
  })
})

describe('parsePrefs', () => {
  it('损坏数据回落为空', () => {
    expect(parsePrefs('{bad')).toEqual({})
    expect(parsePrefs(null)).toEqual({})
    expect(parsePrefs('{"codex":{"model":"m","effort":"high","fast":true},"x":1}')).toEqual({
      codex: { model: 'm', effort: 'high', serviceTier: 'priority' },
    })
  })
})

describe('contextUsage', () => {
  it('按最近一次 totalTokens 计算占比', () => {
    expect(contextUsage({ last: { totalTokens: 50_000 }, modelContextWindow: 200_000 })).toEqual({
      used: 50_000,
      window: 200_000,
      percent: 25,
    })
    expect(contextUsage({ last: { totalTokens: 1 }, modelContextWindow: null })).toBeNull()
    expect(contextUsage(undefined)).toBeNull()
  })

  it('格式化 token 数', () => {
    expect(formatTokens(950)).toBe('950')
    expect(formatTokens(1500)).toBe('1500')
    expect(formatTokens(258_000)).toBe('25.8万')
    expect(formatTokens(99_999_999)).toBe('1亿')
    expect(formatTokens(607_187_551)).toBe('6.07亿')
  })
})
