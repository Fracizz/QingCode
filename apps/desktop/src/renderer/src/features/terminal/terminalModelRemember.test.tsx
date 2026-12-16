// @vitest-environment jsdom
import type { ModelOption } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, expect, it } from 'vitest'
import { sessionKey } from '../../lib/agents'
import { useModels } from '../../store/models'
import { terminalNewSessionModel, useRememberTerminalModel } from './terminalModelPrefs'

const option = (model: string, efforts: string[]) => ({
  model, displayName: model, efforts: efforts.map((value) => ({ value })), defaultEffort: efforts[0] ?? null,
  isDefault: false, hidden: false, serviceTiers: [],
}) as unknown as ModelOption

const models = [option('claude-sonnet-5-5', ['low', 'medium', 'high']), option('claude-opus-5-5', ['low', 'high', 'max'])]

function Probe({ sessionId, ...state }: { sessionId: string; model?: string; effort?: string; launchModel?: string; modelSwitched?: boolean }) {
  useRememberTerminalModel(true, 't1', sessionId, state)
  return null
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  localStorage.clear()
  useModels.setState({
    prefs: { claude: { model: 'claude-sonnet-5-5', effort: 'medium', serviceTier: null } }, draftPrefs: {}, threadPrefs: {},
    lists: { [sessionKey('t1', 'claude')]: { models, loading: false, error: null, loadedAt: Date.now() } },
  })
})

it('终端里切换模型和强度后，新建 Claude 终端对话沿用上次选择', () => {
  const root = createRoot(document.createElement('div'))
  // 打开旧会话读到的初始配置不改默认。
  act(() => root.render(<Probe sessionId="s1" model="claude-opus-5-5" effort="low" />))
  expect(terminalNewSessionModel('t1')).toEqual({ model: 'claude-sonnet-5-5', effort: 'medium' })
  act(() => root.render(<Probe sessionId="s1" model="claude-opus-5-5" effort="max" />))
  // 只改强度也记下当前模型，强度才会被默认模型支持。
  expect(terminalNewSessionModel('t1')).toEqual({ model: 'claude-opus-5-5', effort: 'max' })
  act(() => root.render(<Probe sessionId="s1" model="claude-sonnet-5-5" effort="high" />))
  expect(terminalNewSessionModel('t1')).toEqual({ model: 'claude-sonnet-5-5', effort: 'high' })
  act(() => root.render(<Probe sessionId="s1" model="claude-opus-5-5" effort="high" />))
  expect(terminalNewSessionModel('t1')).toEqual({ model: 'claude-opus-5-5', effort: 'high' })
  expect(JSON.parse(localStorage.getItem('qn-model-prefs') ?? '{}').claude).toMatchObject({ model: 'claude-opus-5-5', effort: 'high' })
  // 换到另一个会话重新取基准。
  act(() => root.render(<Probe sessionId="s2" model="claude-sonnet-5-5" effort="low" />))
  expect(terminalNewSessionModel('t1')).toEqual({ model: 'claude-opus-5-5', effort: 'high' })
  act(() => root.unmount())
})
