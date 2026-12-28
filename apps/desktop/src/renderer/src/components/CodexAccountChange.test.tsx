// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { BackendCallError, call } from '../lib/backend'
import { useTargets } from '../store/targets'
import { CodexAccountChange } from './CodexAccountChange'

vi.mock('../lib/backend', async (original) => ({
  ...await original<typeof import('../lib/backend')>(), call: vi.fn(),
}))

it('自动核对换号，确认前不重启，忙时可重试，旧服务不提示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useTargets.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const request = vi.mocked(call)
  useTargets.setState({
    targets: [{ id: 'local', kind: 'local', name: '本机' }],
    states: { local: { id: 'local', state: 'ready' } },
  })
  try {
    request.mockRejectedValueOnce(new BackendCallError('method', 'old'))
    await act(() => root.render(<CodexAccountChange targetId="local" revision={0} />))
    expect(host.textContent).toBe('')
    expect(request).toHaveBeenCalledExactlyOnceWith('server.req', {
      targetId: 'local', method: 'codex.accountSync', params: {},
    })
    request.mockResolvedValueOnce({ state: 'changed', confirmation: 'one' })
    await act(() => { window.dispatchEvent(new Event('focus')) })
    expect(host.textContent).toContain('检测到 Codex 账号已切换')
    expect(request).toHaveBeenCalledTimes(2)
    request.mockRejectedValueOnce(new BackendCallError('agent_busy', 'busy'))
    await act(() => host.querySelector('button')!.click())
    expect(request).toHaveBeenLastCalledWith('server.req', {
      targetId: 'local', method: 'codex.accountSync', params: { confirm: 'one' },
    })
    expect(host.textContent).toContain('任务结束后重试')
    request.mockResolvedValueOnce({ state: 'restarted' })
    await act(() => host.querySelector('button')!.click())
    expect(host.textContent).toBe('Codex 已重启')
    expect(host.querySelector('button')).toBeNull()
  } finally {
    await act(() => root.unmount())
    useTargets.setState(previous, true)
    request.mockReset()
    vi.unstubAllGlobals()
  }
})
