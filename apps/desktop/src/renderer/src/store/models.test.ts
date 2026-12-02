import { beforeEach, describe, expect, it } from 'vitest'
import { sessionKey } from '../lib/agents'
import { EMPTY_PREFS, type ModelOption } from '../lib/models'
import { matchModelOption, overridesFor, prefsFor, threadPrefsKey, useModels } from './models'

const option = (model: string, efforts: string[], isDefault = false): ModelOption => ({
  id: model,
  model,
  displayName: model,
  description: '',
  hidden: false,
  isDefault,
  efforts: efforts.map((value) => ({ value, description: '' })),
  defaultEffort: efforts[0] ?? null,
  serviceTiers: [],
})

describe('按会话记模型与推理强度', () => {
  beforeEach(() => {
    useModels.setState({
      lists: { [sessionKey('local', 'codex')]: { models: [option('a', ['low', 'high'], true), option('b', ['medium', 'high'])], loading: false, error: null } },
      prefs: {},
      draftPrefs: {},
      threadPrefs: {},
    })
  })

  it('手动改选只影响自己的会话或草稿，确认发送后才成为新会话默认', () => {
    const { setPrefs, clearDraftPrefs, markThreadSent } = useModels.getState()
    setPrefs('codex', { model: 'b', effort: 'high' }, { targetId: 'local', threadId: 't1' })
    expect(prefsFor(useModels.getState(), 'local', 'codex', null)).toEqual(EMPTY_PREFS)
    setPrefs('codex', { effort: 'low' }, { targetId: 'local', threadId: null })

    const state = useModels.getState()
    expect(prefsFor(state, 'local', 'codex', 't1')).toEqual({ model: 'b', effort: 'high', serviceTier: null })
    expect(prefsFor(state, 'local', 'codex', null)).toEqual({ ...EMPTY_PREFS, effort: 'low' })
    expect(overridesFor('local', 'codex', 't1')).toMatchObject({ model: 'b', effort: 'high' })
    setPrefs('codex', { effort: 'medium' }, { targetId: 'local', threadId: 't1' })
    markThreadSent('local', 'codex', 't1', { model: 'b', effort: 'high', serviceTier: null }, { model: 'b', effort: 'high' })
    expect(overridesFor('local', 'codex', 't1')).toMatchObject({ model: 'b', effort: 'medium' })
    expect(overridesFor('local', 'codex', null)).toMatchObject({ model: 'a', effort: 'low' })
    clearDraftPrefs()
    expect(overridesFor('local', 'codex', null)).toMatchObject({ model: 'b', effort: 'high' })
  })

  it('发送时固定到会话后，再改默认不影响已有会话', () => {
    const { markThreadSent, rememberThreadPrefs } = useModels.getState()
    markThreadSent('codex-host', 'codex', 't0', { model: 'b', effort: 'medium', serviceTier: null })
    rememberThreadPrefs('local', 'codex', 't1', prefsFor(useModels.getState(), 'local', 'codex', 't1'))
    markThreadSent('local', 'codex', 't2', { model: 'a', effort: 'high', serviceTier: null })

    expect(overridesFor('local', 'codex', 't1')).toMatchObject({ model: 'b', effort: 'medium' })
    expect(useModels.getState().threadPrefs[threadPrefsKey('local', 'codex', 't1')]).toEqual({ model: 'b', effort: 'medium', serviceTier: null })
  })

  it('不同目标或 Agent 下同 id 的会话互不影响', () => {
    useModels.getState().setPrefs('codex', { model: 'b' }, { targetId: 'local', threadId: 't1' })
    expect(useModels.getState().threadPrefs[threadPrefsKey('remote', 'codex', 't1')]).toBeUndefined()
    expect(prefsFor(useModels.getState(), 'local', 'claude', 't1')).toBe(EMPTY_PREFS)
  })

  it('历史会话没有本机记录时沿用会话历史里的配置，已有本机选择不覆盖', () => {
    const { seedFromHistory, setPrefs, markThreadSent } = useModels.getState()
    markThreadSent('local', 'codex', 't0', { model: 'a', effort: 'low', serviceTier: 'priority' })
    seedFromHistory('local', 'codex', 'old', { model: 'b', effort: 'high' })
    expect(prefsFor(useModels.getState(), 'local', 'codex', 'old')).toMatchObject({ model: 'b', effort: 'high', serviceTier: 'priority' })

    setPrefs('codex', { effort: 'medium' }, { targetId: 'local', threadId: 'old' })
    seedFromHistory('local', 'codex', 'old', { model: 'b', effort: 'high' })
    expect(prefsFor(useModels.getState(), 'local', 'codex', 'old').effort).toBe('medium')
  })

  it('Claude 历史的完整模型 ID 对应到别名，强度缺失时不借用本机默认强度；对不上或列表未就绪时不落记录', () => {
    const { seedFromHistory, markThreadSent } = useModels.getState()
    markThreadSent('local', 'claude', 't0', { ...EMPTY_PREFS, effort: 'xhigh' })
    seedFromHistory('local', 'claude', 'early', { model: 'claude-opus-5-5', effort: null })
    expect(useModels.getState().threadPrefs).toEqual({})

    useModels.setState((state) => ({ lists: { ...state.lists, [sessionKey('local', 'claude')]: {
      models: [option('default', ['high'], true), option('opus', ['high', 'xhigh']), option('sonnet', ['high']), option('sonnet[1m]', ['high'])],
      loading: false, error: null,
    } } }))
    seedFromHistory('local', 'claude', 't1', { model: 'claude-opus-5-5', effort: null })
    expect(prefsFor(useModels.getState(), 'local', 'claude', 't1')).toMatchObject({ model: 'opus', effort: null, serviceTier: null })
    seedFromHistory('local', 'claude', 't2', { model: 'claude-mystery-1', effort: null })
    expect(useModels.getState().threadPrefs[threadPrefsKey('local', 'claude', 't2')]).toBeUndefined()
    // 没有记录的已有会话不套用本机默认，发送时不带模型和强度覆盖。
    expect(prefsFor(useModels.getState(), 'local', 'claude', 't2')).toEqual(EMPTY_PREFS)
    expect(overridesFor('local', 'claude', 't2')).toEqual({})
  })

  it('pi 历史按 provider/id 精确对应，并带回思考档位', () => {
    useModels.setState((state) => ({ lists: { ...state.lists, [sessionKey('local', 'pi')]: {
      models: [option('openai/gpt-5', ['low', 'high'], true), option('zen/hy4', ['low', 'high'])], loading: false, error: null,
    } } }))
    useModels.getState().seedFromHistory('local', 'pi', 'p1', { model: 'zen/hy4', effort: 'high' })
    expect(overridesFor('local', 'pi', 'p1')).toEqual({ model: 'zen/hy4', effort: 'high' })
  })
})

describe('matchModelOption', () => {
  const models = [option('default', [], true), option('opus', []), option('sonnet', []), option('sonnet[1m]', []), option('opusplan', [])]
  it('精确匹配优先，否则取被完整 ID 包含的最长无后缀别名', () => {
    expect(matchModelOption(models, 'sonnet[1m]')).toBe('sonnet[1m]')
    expect(matchModelOption(models, 'claude-sonnet-5-5')).toBe('sonnet')
    expect(matchModelOption(models, 'claude-opus-5-5[1m]')).toBe('opus')
    expect(matchModelOption(models, 'gpt-5')).toBeNull()
  })
})
