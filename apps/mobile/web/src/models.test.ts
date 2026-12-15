import { describe, expect, it } from 'vitest'
import {
  EMPTY_PREFS,
  effortHint,
  effortLabel,
  overridesFor,
  parsePrefs,
  pickModel,
  prefsFor,
  putThreadPrefs,
  resolveSelection,
  threadPrefsKey,
  toModelOptions,
  triggerLabel,
  visibleModels,
} from './models'

const RAW = {
  data: [
    {
      id: 'm1',
      model: 'gpt-big',
      displayName: 'Big',
      description: 'For complex tasks',
      isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
      defaultReasoningEffort: 'low',
      serviceTiers: [{ id: 'priority', name: 'Fast' }],
    },
    { id: 'm2', model: 'gpt-small', supportedReasoningEfforts: [{ reasoningEffort: 'minimal' }] },
    { id: 'm3', model: 'gpt-hidden', hidden: true },
    { displayName: '缺 model 字段' },
    'bad',
  ],
}

describe('model/list 归一化与选择', () => {
  const models = toModelOptions(RAW)

  it('丢弃坏条目，补全显示名与档位', () => {
    expect(models.map((item) => item.model)).toEqual(['gpt-big', 'gpt-small', 'gpt-hidden'])
    expect(models[1]?.displayName).toBe('gpt-small')
    expect(models[0]?.serviceTiers[0]?.id).toBe('priority')
    expect(models[1]?.serviceTiers).toEqual([])
    expect(toModelOptions(null)).toEqual([])
    expect(visibleModels(models).map((item) => item.model)).toEqual(['gpt-big', 'gpt-small'])
    expect(visibleModels(models, 'gpt-hidden').map((item) => item.model)).toContain('gpt-hidden')
  })

  it('偏好失效时回落默认模型 / 默认强度', () => {
    expect(resolveSelection(models, EMPTY_PREFS)).toMatchObject({ effort: 'low', serviceTier: null })
    expect(resolveSelection(models, EMPTY_PREFS).model?.model).toBe('gpt-big')
    expect(resolveSelection(models, { model: 'gone', effort: 'high', serviceTier: 'priority' }).model?.model).toBe('gpt-big')
    expect(resolveSelection(models, { model: 'gpt-small', effort: 'high', serviceTier: 'priority' })).toMatchObject({
      effort: 'minimal',
      serviceTier: null,
    })
    expect(triggerLabel(resolveSelection(models, EMPTY_PREFS))).toBe('Big · 低')
    expect(effortLabel('xhigh')).toBe('超高')
    expect(effortLabel('weird')).toBe('Weird')
  })

  it('按名称、标识和描述搜索模型，保留当前的隐藏模型规则', () => {
    expect(visibleModels(models, null, '  BiG  ').map((item) => item.model)).toEqual(['gpt-big'])
    expect(visibleModels(models, null, 'gpt-small').map((item) => item.model)).toEqual(['gpt-small'])
    expect(visibleModels(models, null, 'complex').map((item) => item.model)).toEqual(['gpt-big'])
    expect(visibleModels(models, null, 'hidden')).toEqual([])
    expect(visibleModels(models, 'gpt-hidden', 'hidden').map((item) => item.model)).toEqual(['gpt-hidden'])
  })

  it('可按解析后的完整 ID 搜索 Claude 别名，展示 SDK 名称', () => {
    const claude = toModelOptions([{ model: 'opus', displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5' }])
    expect(visibleModels(claude, null, 'claude-opus-5-5')).toMatchObject([{ model: 'opus', displayName: 'Opus 5.5' }])
  })

  it('识别旧 Claude Server 的拼接格式，保留直接返回的版本名', () => {
    const opus = { model: 'opus', displayName: 'claude-opus-5-5 (Opus 5.5)' }
    const fable = { model: 'claude-fable-5-1', displayName: 'Fable 5.1' }
    const claude = toModelOptions({ data: [opus, fable] }, 'claude')
    expect(visibleModels(claude, null, 'claude-opus-5-5')).toMatchObject([{ model: 'opus', displayName: 'Opus 5.5' }])
    expect(claude[1]).toMatchObject(fable)
  })

  it('持续档按模型能力显示，恢复时保留原始 ID，切换模型后回落', () => {
    const options = toModelOptions([
      { model: 'astra', supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'persistent' }] },
      ...RAW.data,
    ], 'codex')
    const prefs = parsePrefs(JSON.stringify({ codex: { model: 'astra', effort: 'persistent' } })).codex!
    expect(triggerLabel(resolveSelection(options, prefs))).toBe('astra · 持续')
    expect(effortHint('persistent')).toContain('耗时较长')
    expect(overridesFor('codex', options, prefs).effort).toBe('persistent')
    expect(overridesFor('codex', options, pickModel(options, prefs, 'gpt-big')).effort).toBe('low')
  })

  it('换模型时清掉新模型不支持的强度', () => {
    expect(pickModel(models, { model: 'gpt-big', effort: 'high', serviceTier: null }, 'gpt-small')).toEqual({
      model: 'gpt-small',
      effort: null,
      serviceTier: null,
    })
    expect(pickModel(models, { model: null, effort: 'low', serviceTier: 'priority' }, 'gpt-big')).toEqual({
      model: 'gpt-big',
      effort: 'low',
      serviceTier: 'priority',
    })
  })
})

describe('turn/start 覆盖项', () => {
  const models = toModelOptions(RAW)

  it('Codex 发送生效选择与快速档', () => {
    expect(overridesFor('codex', models, EMPTY_PREFS)).toEqual({ model: 'gpt-big', effort: 'low', serviceTier: null })
    expect(overridesFor('codex', models, { model: 'gpt-big', effort: 'high', serviceTier: 'priority' })).toEqual({
      model: 'gpt-big',
      effort: 'high',
      serviceTier: 'priority',
    })
    expect(overridesFor('codex', [], { model: 'x', effort: 'high', serviceTier: 'priority' })).toEqual({})
  })

  it('Claude / pi 只发显式选过的模型与强度，没有速度档的模型不发 serviceTier', () => {
    const plain = models.map((model) => ({ ...model, serviceTiers: [] }))
    expect(overridesFor('claude', plain, EMPTY_PREFS)).toEqual({})
    expect(overridesFor('claude', plain, { model: 'gpt-small', effort: null, serviceTier: null })).toEqual({ model: 'gpt-small' })
    expect(overridesFor('pi', models, { model: null, effort: 'high', serviceTier: null })).toEqual({ effort: 'high' })
  })

  it('偏好表解析容错', () => {
    expect(parsePrefs('{"codex:local":{"model":"m","effort":"","fast":true},"x":1}')).toEqual({
      'codex:local': { model: 'm', effort: null, serviceTier: 'priority' },
    })
    expect(parsePrefs('not json')).toEqual({})
    expect(parsePrefs(null)).toEqual({})
  })
})

describe('按会话记忆模型偏好', () => {
  const models = toModelOptions(RAW)
  const sid = 'codex:local'

  it('会话记录优先，其次会话历史配置，最后 agent 默认', () => {
    const table = {
      [sid]: { model: 'gpt-big', effort: 'high', serviceTier: 'priority' },
      [threadPrefsKey(sid, 't1')]: { model: 'gpt-big', effort: 'low', serviceTier: null },
    }
    expect(prefsFor(table, 'codex', sid, null, models)).toEqual(table[sid])
    expect(prefsFor(table, 'codex', sid, 't1', models)).toEqual(table[threadPrefsKey(sid, 't1')])
    expect(prefsFor(table, 'codex', sid, 't2', models, { model: 'gpt-big', effort: null }))
      .toMatchObject({ model: 'gpt-big', effort: null, serviceTier: 'priority' })
    // 历史模型不在列表里或列表未加载时回落 agent 默认。
    expect(prefsFor(table, 'codex', sid, 't2', models, { model: 'gone', effort: 'low' })).toEqual(table[sid])
    expect(prefsFor(table, 'codex', sid, 't2', [], { model: 'gpt-big', effort: 'low' })).toEqual(table[sid])
    expect(prefsFor({}, 'codex', sid, 't3', models)).toEqual(EMPTY_PREFS)
  })

  it('Claude 历史的完整模型 ID 对应到别名，缺强度时不借用本机默认强度', () => {
    const claude = toModelOptions([
      { model: 'default', displayName: '默认' },
      { model: 'opus', displayName: 'Opus' },
      { model: 'opus[1m]', displayName: 'Opus 1M' },
    ])
    const table = { 'claude:local': { model: null, effort: 'max', serviceTier: null } }
    // 电脑端的会话没有显式强度时，手机不能把自己的默认强度发回去改写它。
    expect(prefsFor(table, 'claude', 'claude:local', 't', claude, { model: 'claude-opus-5-5', effort: null }))
      .toMatchObject({ model: 'opus', effort: null, serviceTier: null })
    expect(prefsFor(table, 'claude', 'claude:local', 't', claude, { model: 'claude-opus-5-5', effort: 'high' }))
      .toMatchObject({ model: 'opus', effort: 'high' })
  })

  it('Claude 会话历史没给出模型时不套用本机默认，新会话仍用默认', () => {
    const claude = toModelOptions([{ model: 'sonnet', displayName: 'Sonnet' }, { model: 'opus', displayName: 'Opus' }])
    const table = { claude: { model: 'sonnet', effort: 'high', serviceTier: null } }
    expect(prefsFor(table, 'claude', 'claude:local', 't', claude)).toEqual(EMPTY_PREFS)
    expect(prefsFor(table, 'claude', 'claude:local', 't', claude, { model: 'gone', effort: null })).toEqual(EMPTY_PREFS)
    expect(prefsFor(table, 'claude', 'claude:local', null, claude)).toMatchObject({ model: 'sonnet', effort: 'high' })
  })

  it('Codex 历史回报的服务档位恢复快速开关，没回报时沿用默认', () => {
    const table = { [sid]: { model: null, effort: null, serviceTier: 'priority' } }
    expect(prefsFor(table, 'codex', sid, 't', models, { model: 'gpt-big', effort: null, serviceTier: null }).serviceTier).toBeNull()
    expect(prefsFor({}, 'codex', sid, 't', models, { model: 'gpt-big', effort: null, serviceTier: 'priority' }).serviceTier).toBe('priority')
    expect(prefsFor(table, 'codex', sid, 't', models, { model: 'gpt-big', effort: null }).serviceTier).toBe('priority')
  })

  it('电脑端用别的模型发过消息后，手机改用历史里的配置', () => {
    const key = threadPrefsKey(sid, 't')
    const table = { [key]: { model: 'gpt-big', effort: 'high', serviceTier: null, seen: { model: 'gpt-big', effort: 'high' } } }
    expect(prefsFor(table, 'codex', sid, 't', models, { model: 'gpt-big', effort: 'high' })).toBe(table[key])
    expect(prefsFor(table, 'codex', sid, 't', models, { model: 'gpt-small', effort: 'minimal' }))
      .toMatchObject({ model: 'gpt-small', effort: 'minimal' })
  })

  it('新会话默认按 agent 记，换主机沿用，旧版按主机存的默认仅作回落', () => {
    const last = { model: 'gpt-small', effort: 'minimal', serviceTier: null }
    const table = { codex: last, [sid]: { model: 'gpt-big', effort: 'high', serviceTier: 'priority' } }
    expect(prefsFor(table, 'codex', sid, null, models)).toEqual(last)
    expect(prefsFor(table, 'codex', 'codex:remote', null, models)).toEqual(last)
  })

  it('会话记录有上限，agent 默认不被淘汰', () => {
    let table: Record<string, typeof EMPTY_PREFS> = { [sid]: EMPTY_PREFS }
    for (let i = 0; i < 510; i++) table = putThreadPrefs(table, threadPrefsKey(sid, `t${i}`), EMPTY_PREFS)
    expect(table[sid]).toEqual(EMPTY_PREFS)
    expect(table[threadPrefsKey(sid, 't0')]).toBeUndefined()
    expect(table[threadPrefsKey(sid, 't509')]).toEqual(EMPTY_PREFS)
    expect(Object.keys(table)).toHaveLength(501)
  })
})
