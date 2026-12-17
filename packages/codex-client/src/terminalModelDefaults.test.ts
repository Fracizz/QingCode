import { describe, expect, it } from 'vitest'
import type { ModelOption } from './modelSelection'
import { createTerminalModelTracker, terminalLaunchModel } from './terminalModelDefaults'

const option = (model: string, efforts: string[], extra: Partial<ModelOption> = {}) => ({
  model, displayName: model, efforts: efforts.map((value) => ({ value })), defaultEffort: efforts[0] ?? null,
  isDefault: false, hidden: false, serviceTiers: [], ...extra,
}) as unknown as ModelOption

const models = [
  option('default', ['medium', 'high'], { isDefault: true }),
  option('claude-sonnet-5-5', ['low', 'medium', 'high'], { displayName: 'Claude Sonnet 5.5' }),
  option('opus', ['low', 'high', 'max'], { displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5' }),
]

describe('terminalLaunchModel', () => {
  it('与主聊天新会话一致：未选择的项不传，default 别名不作为启动参数', () => {
    expect(terminalLaunchModel({ model: null, effort: null, serviceTier: null }, models)).toEqual({})
    expect(terminalLaunchModel({ model: 'claude-sonnet-5-5', effort: 'high', serviceTier: null }, models))
      .toEqual({ model: 'claude-sonnet-5-5', effort: 'high' })
    expect(terminalLaunchModel({ model: 'default', effort: 'high', serviceTier: null }, models)).toEqual({ effort: 'high' })
    expect(terminalLaunchModel({ model: 'bad model', effort: 'turbo', serviceTier: null }, [])).toEqual({})
  })

  it('已隐藏的模型不再用来启动新会话，强度按账号默认模型核对', () => {
    const prefs = { model: 'claude-sonnet-5-5', effort: 'high', serviceTier: null }
    expect(terminalLaunchModel(prefs, models, ['claude-sonnet-5-5'])).toEqual({ effort: 'high' })
    // 与主聊天相同：默认模型不支持的强度回落到它的默认强度。
    expect(terminalLaunchModel({ ...prefs, effort: 'low' }, models, ['claude-sonnet-5-5'])).toEqual({ effort: 'medium' })
    expect(terminalLaunchModel(prefs, [], ['claude-sonnet-5-5'])).toEqual({ effort: 'high' })
    expect(terminalLaunchModel(prefs, models, ['opus'])).toEqual({ model: 'claude-sonnet-5-5', effort: 'high' })
  })
})

describe('createTerminalModelTracker', () => {
  it('首次回报只作基准，之后的切换连同当前模型一起记为默认', () => {
    const track = createTerminalModelTracker()
    expect(track({ model: 'claude-sonnet-5-5', effort: 'medium' }, models)).toBeUndefined()
    expect(track({ model: 'claude-sonnet-5-5', effort: 'medium' }, models)).toBeUndefined()
    expect(track({ model: 'claude-sonnet-5-5', effort: 'high' }, models)).toEqual({ model: 'claude-sonnet-5-5', effort: 'high' })
    // 显示名与解析后的模型 id 都映射回列表里的选项。
    expect(track({ model: 'Opus 5.5', effort: 'high' }, models)).toEqual({ model: 'opus', effort: 'high' })
    expect(track({ model: 'claude-opus-5-5', effort: 'high' }, models)).toBeUndefined()
  })

  it('换模型后强度短暂读不到：先记模型，重新读到档位后补记一次', () => {
    const track = createTerminalModelTracker()
    track({ model: 'claude-sonnet-5-5', effort: 'high' }, models)
    expect(track({ model: 'opus' }, models)).toEqual({ model: 'opus' })
    expect(track({ model: 'opus' }, models)).toBeUndefined()
    expect(track({ model: 'opus', effort: 'high' }, models)).toEqual({ model: 'opus', effort: 'high' })
    expect(track({ model: 'opus', effort: 'high' }, models)).toBeUndefined()
    expect(track({ model: 'opus', effort: 'max' }, models)).toEqual({ model: 'opus', effort: 'max' })
  })

  it('新会话首条回复前只有启动参数，首次读到的切换回执也记为默认', () => {
    const track = createTerminalModelTracker()
    expect(track({ launchModel: 'claude-sonnet-5-5', effort: 'high' }, models)).toBeUndefined()
    expect(track({ model: 'Opus 5.5', switched: true }, models)).toEqual({ model: 'opus' })
    expect(track({ model: 'Opus 5.5', switched: true, effort: 'high' }, models)).toEqual({ model: 'opus', effort: 'high' })
    expect(track({ model: 'Opus 5.5', switched: true, effort: 'high' }, models)).toBeUndefined()
    expect(track({ model: 'claude-opus-5-5', effort: 'high' }, models)).toBeUndefined()
  })

  it('没有切换时，启动后首次回报的模型只作基准；打开旧会话读到的历史回执也不计入', () => {
    const fresh = createTerminalModelTracker()
    fresh({ launchModel: 'default' }, models)
    expect(fresh({ model: 'claude-opus-5-5', effort: 'high' }, models)).toBeUndefined()
    const old = createTerminalModelTracker()
    expect(old({}, models)).toBeUndefined()
    expect(old({ model: 'Opus 5.5', switched: true, effort: 'high' }, models)).toBeUndefined()
    expect(old({ model: 'Opus 5.5', switched: true, effort: 'max' }, models)).toEqual({ model: 'opus', effort: 'max' })
  })

  it('回执只有显示名时按别名表或解析 ID 对应，版本不符不猜测，列表晚到后补记', () => {
    const aliases = [option('default', [], { isDefault: true }), option('sonnet', []), option('opus', []), option('opusplan', [])]
    const alias = createTerminalModelTracker()
    alias({ launchModel: 'sonnet' }, [])
    expect(alias({ model: 'Opus 5.5', switched: true }, [])).toBeUndefined()
    expect(alias({ model: 'Opus 5.5', switched: true }, aliases)).toEqual({ model: 'opus' })
    expect(alias({ model: 'claude-opus-5-5' }, aliases)).toBeUndefined()

    const resolved = [option('default', [], { isDefault: true, resolvedModel: 'claude-opus-5-5' }),
      option('sonnet', [], { displayName: 'Sonnet', resolvedModel: 'claude-sonnet-5-5' })]
    const switchTo = (model: string) => {
      const track = createTerminalModelTracker()
      track({ launchModel: 'haiku' }, resolved)
      return track({ model, switched: true }, resolved)
    }
    expect(switchTo('Sonnet 5.5')).toEqual({ model: 'sonnet' })
    expect(switchTo('Opus 5.5')).toEqual({ model: 'default' })
    expect(switchTo('Sonnet 4.6')).toBeUndefined()
  })

  it('模型列表未加载时不解析模型，避免加载后别名被误当成切换；未知档位忽略', () => {
    const track = createTerminalModelTracker()
    expect(track({ model: 'claude-opus-5-5', effort: 'turbo' }, [])).toBeUndefined()
    expect(track({ model: 'claude-opus-5-5' }, models)).toBeUndefined()
    expect(track({ model: 'claude-sonnet-5-5' }, models)).toEqual({ model: 'claude-sonnet-5-5' })
  })
})
