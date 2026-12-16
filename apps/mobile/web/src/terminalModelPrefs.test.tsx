// @vitest-environment jsdom
import type { ModelOption } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { sessionKey } from './agents'
import { useApp } from './store'
import { useRememberTerminalModel } from './terminalModelPrefs'

const option = (model: string) => ({
  model, displayName: model, efforts: ['low', 'high', 'max'].map((value) => ({ value })), defaultEffort: 'high',
  isDefault: false, hidden: false, serviceTiers: [],
}) as unknown as ModelOption

function Probe({ sessionId, ...state }: { sessionId: string } & NonNullable<Parameters<typeof useRememberTerminalModel>[3]>) {
  useRememberTerminalModel('desktop', 't1', sessionId, state)
  return null
}

afterEach(() => vi.unstubAllGlobals())

it('新对话首条消息前切换模型后，下一个新建的 Claude 终端对话沿用该模型和思考强度', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useApp.getState()
  const root = createRoot(document.createElement('div'))
  const launch = () => useApp.getState().terminalLaunchModel('desktop', 't1')
  try {
    useApp.setState({
      activeId: 'desktop', modelPrefs: { claude: { model: 'sonnet', effort: 'high', serviceTier: null } },
      models: { [sessionKey('t1', 'claude')]: { models: [option('sonnet'), option('opus')], loading: false, error: null } },
    })
    await act(() => root.render(<Probe sessionId="s1" launchModel="sonnet" effort="high" />))
    expect(launch()).toEqual({ model: 'sonnet', effort: 'high' })
    await act(() => root.render(<Probe sessionId="s1" model="Opus 5.5" modelSwitched />))
    await act(() => root.render(<Probe sessionId="s1" model="Opus 5.5" modelSwitched effort="max" />))
    expect(launch()).toEqual({ model: 'opus', effort: 'max' })
    // 只打开另一个旧会话，不改默认。
    await act(() => root.render(<Probe sessionId="s2" model="Sonnet 5.5" modelSwitched effort="low" />))
    expect(launch()).toEqual({ model: 'opus', effort: 'max' })
  } finally {
    await act(() => root.unmount())
    useApp.setState(previous, true)
  }
})
