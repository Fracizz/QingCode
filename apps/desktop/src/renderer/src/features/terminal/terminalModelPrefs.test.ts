import { describe, expect, it } from 'vitest'
import type { ModelOption } from '@qn/codex-client'
import { terminalLaunchModel } from './terminalModelPrefs'

const option = (model: string, efforts: string[], isDefault = false) => ({
  model, displayName: model, efforts: efforts.map((value) => ({ value })), defaultEffort: efforts[0] ?? null,
  isDefault, hidden: false, serviceTiers: [],
}) as unknown as ModelOption

describe('terminalLaunchModel', () => {
  const models = [option('default', ['medium', 'high'], true), option('claude-sonnet-5-5', ['low', 'medium', 'high']), option('claude-haiku-5-5', [])]

  it('与主聊天新会话一致：未选择的项不传，交给 CLI 自身配置', () => {
    expect(terminalLaunchModel({ model: null, effort: null, serviceTier: null }, models)).toEqual({})
    expect(terminalLaunchModel({ model: 'claude-sonnet-5-5', effort: null, serviceTier: null }, models)).toEqual({ model: 'claude-sonnet-5-5' })
    expect(terminalLaunchModel({ model: 'claude-sonnet-5-5', effort: 'high', serviceTier: null }, models))
      .toEqual({ model: 'claude-sonnet-5-5', effort: 'high' })
  })

  it('default 别名不作为启动参数，列表未加载时按偏好原样传并校验格式', () => {
    expect(terminalLaunchModel({ model: 'default', effort: 'high', serviceTier: null }, models)).toEqual({ effort: 'high' })
    expect(terminalLaunchModel({ model: 'claude-opus-5-5[1m]', effort: 'max', serviceTier: null }, [])).toEqual({ model: 'claude-opus-5-5[1m]', effort: 'max' })
    expect(terminalLaunchModel({ model: 'bad model', effort: 'turbo', serviceTier: null }, [])).toEqual({})
  })
})
