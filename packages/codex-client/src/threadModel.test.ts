import { describe, expect, it } from 'vitest'
import { addEnglishMessages, getLocale, setLocale } from '../../protocol/src/i18n'
import sharedEnglish from './i18n/shared.en'
import { modelOverridesFor, modelSpeedOptions, parseModelPrefs, toModelOptions } from './modelSelection'
import { confirmedModelConfig, historyModelPrefs, inheritedModelPrefs, matchModelOption, reconcileThreadPrefs, sameModelConfig, sentModelPrefs, turnModelNote, type ModelOptionLike } from './threadModel'

const option = (model: string, extra: Partial<ModelOptionLike> = {}): ModelOptionLike => ({
  model, isDefault: false, efforts: [{ value: 'low' }, { value: 'high' }], defaultEffort: 'low', serviceTiers: [], ...extra,
})
const codex = [
  option('gpt-big', { isDefault: true, serviceTiers: [{ id: 'priority', name: 'Fast' }] }),
  option('gpt-small'),
]
const claude = [option('default'), option('opus'), option('opus[1m]'), option('sonnet')]

describe('会话模型配置', () => {
  it('Claude 完整模型 ID 对应到别名', () => {
    expect(matchModelOption(claude, 'claude-opus-5-5')).toBe('opus')
    expect(matchModelOption(claude, 'gpt-5')).toBeNull()
  })

  it('完整 ID 不会对应到版本号更短的旧模型', () => {
    const listed = [option('default'), option('opus'), option('sonnet'), option('claude-opus-5', { hidden: true })]
    expect(matchModelOption(listed, 'claude-opus-5-5')).toBe('opus')
    expect(matchModelOption(listed, 'claude-opus-5')).toBe('claude-opus-5')
    expect(matchModelOption(listed, 'claude-opus-5[1m]')).toBe('claude-opus-5')
  })

  it('强度为空按模型默认比较，跟随默认模型等同于默认模型', () => {
    expect(sameModelConfig(codex, { model: 'gpt-big', effort: null }, { model: 'gpt-big', effort: 'low' })).toBe(true)
    expect(sameModelConfig(codex, { model: null, effort: null }, { model: 'gpt-big', effort: null })).toBe(true)
    expect(sameModelConfig(codex, { model: 'gpt-big', effort: 'high' }, { model: 'gpt-big', effort: 'low' })).toBe(false)
    expect(sameModelConfig(claude, { model: 'opus', effort: 'high' }, { model: 'claude-opus-5-5', effort: null }, 'claude')).toBe(true)
  })

  it('历史 → 偏好，并恢复 Codex 快速档', () => {
    const base = { model: null, effort: 'high', serviceTier: null }
    expect(historyModelPrefs('codex', codex, base, { model: 'gpt-big', effort: null, serviceTier: 'priority' }))
      .toEqual({ model: 'gpt-big', effort: null, serviceTier: 'priority', seen: { model: 'gpt-big', effort: null, serviceTier: 'priority' } })
    expect(historyModelPrefs('claude', claude, base, { model: 'claude-opus-5-5', effort: null })?.effort).toBe('high')
    expect(historyModelPrefs('codex', [], base, { model: 'gpt-big', effort: null })).toBeNull()
  })

  it('另一端换了模型时采用历史，本机自己发的不算', () => {
    const own = { model: 'gpt-big', effort: 'high', serviceTier: 'priority', seen: { model: 'gpt-big', effort: 'high' } }
    // 历史没变（还是记录时看到的）：保持本机，哪怕本机已改选未发送。
    expect(reconcileThreadPrefs('codex', codex, { ...own, model: 'gpt-small' }, { model: 'gpt-big', effort: 'high' })).toBeNull()
    // 历史变成了别的模型：采用历史，没回报的快速档保留本机值。
    expect(reconcileThreadPrefs('codex', codex, own, { model: 'gpt-small', effort: 'low' }))
      .toEqual({ model: 'gpt-small', effort: 'low', serviceTier: 'priority', seen: { model: 'gpt-small', effort: 'low' } })
    // 历史变了但就是本机的选择：只更新 seen。
    const stale = { ...own, seen: { model: 'gpt-small', effort: 'low' } }
    expect(reconcileThreadPrefs('codex', codex, stale, { model: 'gpt-big', effort: 'high' }))
      .toEqual({ ...own, seen: { model: 'gpt-big', effort: 'high' } })
    // Claude 历史没有强度：采用模型时保留本机强度。
    const claudeOwn = { model: 'sonnet', effort: 'max', serviceTier: null, seen: { model: 'claude-sonnet-5-5', effort: null } }
    expect(reconcileThreadPrefs('claude', claude, claudeOwn, { model: 'claude-opus-5-5', effort: null }))
      .toMatchObject({ model: 'opus', effort: 'max' })
  })

  it('记录里没有可用模型时从历史补上，保留本机的强度', () => {
    const seen = { model: 'claude-opus-5-5', effort: null }
    const own = { model: null, effort: 'high', serviceTier: null, seen }
    const fixed = reconcileThreadPrefs('claude', claude, own, seen)
    expect(fixed).toEqual({ model: 'opus', effort: 'high', serviceTier: null, seen })
    expect(reconcileThreadPrefs('claude', claude, fixed!, seen)).toBeNull()
    // 历史只有 default，说明还不知道实际模型。Codex 的空模型本就表示跟随默认。
    const unset = { model: 'default', effort: null }
    expect(reconcileThreadPrefs('claude', claude, { ...own, seen: unset }, unset)).toBeNull()
    const big = { model: 'gpt-small', effort: null }
    expect(reconcileThreadPrefs('codex', codex, { ...own, seen: big }, big)).toBeNull()
    // 先按别名表记下的模型不在真实列表里时重新对应，列表还是别名表时不动。
    const stale = { ...own, model: 'opusplan' }
    expect(reconcileThreadPrefs('claude', claude, stale, seen)?.model).toBe('opus')
    expect(reconcileThreadPrefs('claude', claude.map((item) => ({ ...item, aliasFallback: true })), stale, seen)).toBeNull()
  })

  it('开新会话时沿用原会话选择，首轮覆盖项优先且不带 seen', () => {
    const source = { model: 'gpt-big', effort: 'high', serviceTier: 'priority', seen: { model: 'gpt-big', effort: 'high' } }
    expect(inheritedModelPrefs(source)).toEqual({ model: 'gpt-big', effort: 'high', serviceTier: 'priority' })
    expect(inheritedModelPrefs(source, { model: 'gpt-small', effort: 'low', serviceTier: null }))
      .toEqual({ model: 'gpt-small', effort: 'low', serviceTier: null })
  })

  it('从发送参数和已知的会话配置恢复模型、思考档位和快速档', () => {
    const current = { model: 'gpt-big', effort: 'low', serviceTier: 'priority' }
    expect(sentModelPrefs('codex', codex, { effort: 'high' }, current))
      .toEqual({ model: 'gpt-big', effort: 'high', serviceTier: 'priority' })
    expect(sentModelPrefs('codex', codex, { model: 'gpt-small', effort: 'low', serviceTier: null }, current))
      .toEqual({ model: 'gpt-small', effort: 'low', serviceTier: null })
    expect(sentModelPrefs('claude', claude, { effort: 'high' }, { model: 'claude-opus-5-5', effort: null }))
      .toEqual({ model: 'opus', effort: 'high', serviceTier: null })
    expect(sentModelPrefs('pi', [], {})).toEqual({ model: null, effort: null, serviceTier: null })
  })

  it('两端按相同规则生成发送参数，并仅在显式改选时记下配置', () => {
    const models = toModelOptions({ data: [{
      id: 'm', isDefault: true, inputModalities: ['text'],
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
      defaultReasoningEffort: 'low',
      serviceTiers: [{ id: 'priority', name: 'Fast' }],
    }] })
    expect(models[0]?.imageInput).toBe(false)
    const prefs = { model: null, effort: 'high', serviceTier: 'priority' }
    expect(modelOverridesFor('codex', models, prefs)).toEqual({ model: 'm', effort: 'high', serviceTier: 'priority' })
    expect(modelOverridesFor('claude', toModelOptions([{ model: 'm', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }]),
      { ...prefs, serviceTier: null })).toEqual({ effort: 'high' })
    expect(modelOverridesFor('pi', [], prefs)).toEqual({})

    const current = { model: 'm', effort: 'low', serviceTier: 'priority' }
    const overrides = { effort: 'high', serviceTier: null }
    const sent = sentModelPrefs('codex', models, overrides, current)
    expect(confirmedModelConfig(sent, overrides, current)).toEqual({ model: 'm', effort: 'high', serviceTier: null })
    expect(confirmedModelConfig(sent, { effort: 'high' }, current)?.serviceTier).toBe('priority')
    expect(confirmedModelConfig(sent, {}, current)).toBeUndefined()
  })

  it('同一模型的快速与超快独立发送，切换模型和恢复历史按实际档位处理', () => {
    const models = toModelOptions([{ model: 'sol', serviceTiers: [
      { id: 'ultrafast', name: 'Ultra Fast' }, { id: 'priority', name: 'Fast' },
    ] }, { model: 'astra', serviceTiers: [{ id: 'priority', name: 'Fast' }] }])
    const prefs = { model: 'sol', effort: null, serviceTier: 'ultrafast' }
    expect(modelSpeedOptions('codex', models[0]).map((item) => item.label)).toEqual(['标准', '超快', '快速'])
    expect(modelSpeedOptions('pi', models[0])).toEqual([])
    expect(modelOverridesFor('codex', models, prefs)).toEqual({ model: 'sol', serviceTier: 'ultrafast' })
    expect(modelOverridesFor('codex', models, { ...prefs, model: 'astra' }).serviceTier).toBeNull()
    expect(parseModelPrefs(JSON.stringify({ codex: prefs })).codex).toEqual(prefs)
    const queued = { model: 'sol', serviceTier: 'ultrafast' }
    expect(inheritedModelPrefs({ ...prefs, serviceTier: null }, queued)).toEqual(prefs)
    expect(sentModelPrefs('codex', models, queued)).toEqual(prefs)
    const own = { ...prefs, serviceTier: 'priority', seen: { ...prefs, serviceTier: 'priority' } }
    expect(reconcileThreadPrefs('codex', models, own, prefs)?.serviceTier).toBe('ultrafast')
  })

  it('Claude 快速模式只随支持的模型发送，换到不支持的模型时恢复标准', () => {
    const models = toModelOptions([
      { model: 'opus', isDefault: true, serviceTiers: [{ id: 'fast', name: 'Fast' }] }, { model: 'haiku' },
    ], 'claude')
    const prefs = { model: null, effort: null, serviceTier: 'fast' }
    expect(modelSpeedOptions('claude', models[0]).map((item) => item.label)).toEqual(['标准', '快速'])
    expect(modelSpeedOptions('claude', models[1])).toEqual([])
    expect(modelOverridesFor('claude', models, prefs)).toEqual({ serviceTier: 'fast' })
    expect(modelOverridesFor('claude', models, { ...prefs, serviceTier: null })).toEqual({ serviceTier: null })
    expect(modelOverridesFor('claude', models, { ...prefs, model: 'haiku' })).toEqual({ model: 'haiku', serviceTier: null })
    expect(modelOverridesFor('claude', models, { model: 'haiku', effort: null, serviceTier: null })).toEqual({ model: 'haiku' })
  })

  it('快速和超快的说明按界面语言显示，保留目录倍率及未知说明', () => {
    const ultrafastDescription = 'The fastest available responses for latency-sensitive work.'
    const [model, astra] = toModelOptions([{ model: 'sol', serviceTiers: [
      { id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
      { id: 'ultrafast', name: 'Ultra Fast', description: '2.5× speed, increased usage.' },
      { id: 'custom', name: 'Custom', description: 'Provider-defined speed' },
    ] }, { model: 'astra', serviceTiers: [
      { id: 'custom-speed', name: 'Ultra Fast', description: ultrafastDescription },
    ] }])
    const locale = getLocale()
    addEnglishMessages(sharedEnglish)
    try {
      setLocale('zh')
      expect(modelSpeedOptions('codex', model)).toEqual([
        { id: null, label: '标准', description: '', boltCount: 0 },
        { id: 'priority', label: '快速', description: '2 倍速度，用量增加', boltCount: 1 },
        { id: 'ultrafast', label: '超快', description: '2.5 倍速度，用量增加', boltCount: 2 },
        { id: 'custom', label: 'Custom', description: 'Provider-defined speed', boltCount: 1 },
      ])
      expect(modelSpeedOptions('codex', astra)[1]).toEqual({
        id: 'custom-speed', label: '超快', description: '响应速度最快，适合对延迟敏感的任务', boltCount: 2,
      })
      setLocale('en')
      expect(modelSpeedOptions('codex', model)).toEqual([
        { id: null, label: 'Standard', description: '', boltCount: 0 },
        { id: 'priority', label: 'Fast', description: '2x speed, increased usage', boltCount: 1 },
        { id: 'ultrafast', label: 'Ultrafast', description: '2.5× speed, increased usage.', boltCount: 2 },
        { id: 'custom', label: 'Custom', description: 'Provider-defined speed', boltCount: 1 },
      ])
      expect(modelSpeedOptions('codex', astra)[1]?.description).toBe(ultrafastDescription)
    } finally {
      setLocale(locale)
    }
  })

  it('换了模型或强度才生成提示，首轮或未显式指定模型时不提示', () => {
    const label = (config: { model: string; effort: string | null }) => `${config.model} ${config.effort ?? ''}`.trim()
    const thread = { savedConfig: { model: 'gpt-big', effort: null } }
    expect(turnModelNote('codex', codex, thread, { model: 'gpt-big', effort: 'low' }, 'c1', label)).toEqual({ config: { model: 'gpt-big', effort: 'low' } })
    expect(turnModelNote('codex', codex, thread, { model: 'gpt-small', effort: 'low' }, 'c1', label)?.notice)
      .toMatchObject({ id: 'model-switch-c1', anchor: 'c1' })
    expect(turnModelNote('codex', codex, { ...thread, lastTurnConfig: { model: 'gpt-small', effort: 'low' } },
      { model: 'gpt-small', effort: 'low' }, 'c2', label)?.notice).toBeUndefined()
    expect(turnModelNote('codex', codex, undefined, { model: 'gpt-small' }, 'c3', label)?.notice).toBeUndefined()
    expect(turnModelNote('claude', claude, thread, {}, 'c4', label)).toBeNull()
  })
})
