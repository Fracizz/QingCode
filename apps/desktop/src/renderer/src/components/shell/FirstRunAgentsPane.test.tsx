// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LOCAL_TARGET } from '../../../../shared/backendApi'
import { useSettings } from '../../features/settings/settingsStore'
import { call } from '../../lib/backend'
import { copyText } from '../../lib/clipboard'
import { useTargets } from '../../store/targets'
import { TooltipProvider } from '../primitives'
import { FirstRunAgentsPane } from './FirstRunAgentsPane'

vi.mock('../../lib/backend', async (load) => ({ ...await load<typeof import('../../lib/backend')>(), call: vi.fn() }))
vi.mock('../../lib/clipboard', () => ({ copyText: vi.fn(async () => true) }))

it('未登录时逐步说明怎么登录，登录状态不明时提示仍可直接开始', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const targets = useTargets.getState()
  const settings = useSettings.getState()
  vi.mocked(call).mockImplementation((async (_method: string, request: { method: string; params: { agent: string } }) => {
    if (request.method === 'agent.probe') return { found: request.params.agent !== 'pi', path: '', version: '1.0.0' }
    return { status: request.params.agent === 'codex' ? 'required' : 'unknown' }
  }) as typeof call)
  useTargets.setState({ targets: [LOCAL_TARGET], states: { local: { id: 'local', state: 'ready' } } })
  useSettings.setState({ loaded: true })
  const onDone = vi.fn()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const button = (label: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === label)
  try {
    await act(() => root.render(<TooltipProvider><FirstRunAgentsPane targetId="local" onDone={onDone} /></TooltipProvider>))
    await vi.waitFor(() => expect(host.querySelectorAll('ul[aria-label="AI 助手检查结果"] ol li')).toHaveLength(3))
    const [codex, claude, pi] = host.querySelectorAll('ul[aria-label="AI 助手检查结果"] > li')
    expect(codex!.textContent).toContain('点窗口顶部的「终端」')
    await act(() => button('复制命令')!.click())
    expect(copyText).toHaveBeenCalledWith('codex login', expect.anything())
    expect(claude!.textContent).toContain('没能确认是否已登录')
    expect(pi!.textContent).toContain('未安装')
    expect(button('开始对话')).toBeUndefined()
    await act(() => button('先进去看看')!.click())
    expect(onDone).toHaveBeenCalledExactlyOnceWith()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(targets, true)
    useSettings.setState(settings, true)
    vi.unstubAllGlobals()
  }
})
