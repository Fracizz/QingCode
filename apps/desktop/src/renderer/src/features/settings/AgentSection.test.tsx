// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useTargets } from '../../store/targets'
import { AgentSection } from './AgentSection'
import { defaultAppSettings } from './settingsModel'
import { useSettings } from './settingsStore'

const call = vi.hoisted(() => vi.fn(async () => ({})))
vi.mock('../../lib/backend', async (original) => ({
  ...await original<typeof import('../../lib/backend')>(),
  call,
}))

it('按目标和 Agent 折叠，只有确认后才按当前配置重启选中的 Agent', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousTargets = useTargets.getState()
  const previousSettings = useSettings.getState()
  useTargets.setState({
    loaded: true,
    targets: [
      { id: 'local', kind: 'local', name: '本机' },
      { id: 'remote', kind: 'ssh', name: 'WinDev', host: 'dev.test', port: 22, username: 'user', auth: { kind: 'agent' } },
    ],
    states: { remote: { id: 'remote', state: 'ready' } },
  })
  useSettings.setState({
    loaded: true,
    settings: { ...defaultAppSettings(), agents: { remote: {
      claude: { enabled: true, path: 'C:\\bin\\claude.exe', configDir: 'C:\\profile' },
    } } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const findDetails = (name: string) => Array.from(host.querySelectorAll('summary'))
    .find((summary) => summary.textContent?.includes(name) && !summary.closest('details')?.parentElement?.closest('details'))!
  const button = (parent: ParentNode, label: string) =>
    Array.from(parent.querySelectorAll('button')).find((item) => item.textContent?.trim() === label)!

  try {
    await act(() => root.render(<AgentSection visible={(id) => id === 'agents'} searching={false} />))
    expect(findDetails('本机').parentElement).toHaveProperty('open', true)
    const target = findDetails('WinDev')
    expect(target.parentElement).toHaveProperty('open', false)
    await act(() => target.click())
    expect(target.parentElement).toHaveProperty('open', true)
    const summary = Array.from(target.parentElement!.querySelectorAll('summary'))
      .find((item) => item.textContent?.startsWith('Claude'))!
    const row = summary.parentElement!
    expect(row).toHaveProperty('open', false)
    await act(() => summary.click())
    expect(row).toHaveProperty('open', true)

    await act(() => button(row, '强制重启').click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('WinDev')
    expect(dialog.textContent).toContain('Claude')
    expect(call).not.toHaveBeenCalled()
    await act(() => button(dialog, '强制重启').click())
    expect(call).toHaveBeenCalledExactlyOnceWith('server.req', {
      targetId: 'remote', method: 'agent.restart',
      params: { agent: 'claude', claudePath: 'C:\\bin\\claude.exe', claudeConfigDir: 'C:\\profile' },
    })
    expect(row.querySelector('[role="status"]')?.textContent).toBe('已重启')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(previousTargets, true)
    useSettings.setState(previousSettings, true)
    vi.unstubAllGlobals()
  }
})
