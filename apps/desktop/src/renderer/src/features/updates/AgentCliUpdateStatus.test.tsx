// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentUpdatesResult } from '@qn/protocol'
import { LOCAL_TARGET, type Target } from '../../../../shared/backendApi'
import { call } from '../../lib/backend'
import { useTargets } from '../../store/targets'
import { defaultAppSettings } from '../settings/settingsModel'
import { useSettings } from '../settings/settingsStore'
import { AgentCliUpdateStatus } from './AgentCliUpdateStatus'
import { useAgentCliUpdates } from './agentCliUpdates'

vi.mock('../../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/backend')>(),
  call: vi.fn(),
}))

const request = vi.mocked(call)
const ssh = { id: 'ssh1', kind: 'ssh', name: '93', host: '192.168.10.93', user: 'root', port: 22 } as unknown as Target
const local: AgentUpdatesResult = { checkedAt: 0, agents: [
  { agent: 'claude', installed: '2.1.0', latest: '2.2.0', updateAvailable: true, method: 'native', command: 'claude update', runnable: true },
  { agent: 'codex', installed: '0.172.0', latest: '0.173.0', updateAvailable: true, method: 'brew', command: 'brew upgrade codex' },
] }
const remote: AgentUpdatesResult = { checkedAt: 0, agents: [
  { agent: 'pi', installed: '1.0.0', latest: '1.1.0', updateAvailable: true, method: 'npm', command: 'npm install --global pi', runnable: true },
] }
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
let previous: { targets: ReturnType<typeof useTargets.getState>; settings: ReturnType<typeof useSettings.getState> }

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  request.mockReset()
  previous = { targets: useTargets.getState(), settings: useSettings.getState() }
  useAgentCliUpdates.setState({ byTarget: {}, runs: {} })
  useTargets.setState({
    targets: [LOCAL_TARGET, ssh],
    states: { local: { id: 'local', state: 'ready' }, ssh1: { id: 'ssh1', state: 'ready' } } as never,
  })
  useSettings.setState({ settings: defaultAppSettings(), loaded: true })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useTargets.setState(previous.targets, true)
  useSettings.setState(previous.settings, true)
  vi.unstubAllGlobals()
})

it('按目标分组列出更新，确认后执行升级', async () => {
  let finish!: (value: unknown) => void
  request.mockImplementation(async (_method, params) => {
    const { targetId, method } = params as { targetId: string; method: string }
    if (method === 'agent.updates') return targetId === 'local' ? local : remote
    if (method === 'agent.update') return new Promise((resolve) => { finish = resolve })
    throw new Error(method)
  })
  await act(() => root.render(<AgentCliUpdateStatus />))
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="有 3 个 CLI 更新可用"]')!
  expect(trigger.textContent).toBe('3')

  await act(() => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    trigger.click()
  })
  const popover = document.body.querySelector('[role="dialog"]')!
  const headings = [...popover.querySelectorAll('h3')].map((item) => item.textContent)
  expect(headings).toEqual(['此电脑', '93'])
  expect(popover.textContent).toContain('2.1.0 → 2.2.0')
  // Homebrew 安装不能直接执行，只给复制命令。
  expect([...popover.querySelectorAll('button')].some((button) => button.textContent === '复制命令')).toBe(true)

  const update = [...popover.querySelectorAll('button')].find((button) => button.textContent === '更新')!
  await act(() => update.click())
  const dialog = [...document.body.querySelectorAll('[role="dialog"]')].at(-1)!
  expect(dialog.textContent).toContain('claude update')
  const confirm = [...dialog.querySelectorAll('button')].find((button) => button.textContent === '升级')!
  await act(() => confirm.click())
  expect(request).toHaveBeenCalledWith('server.req', { targetId: 'local', method: 'agent.update', params: { agent: 'claude' } })
  expect(host.querySelector('button[aria-label="正在更新 CLI"]')).not.toBeNull()

  // 升级后重新检测读到新版本（复制一份，不改共用的测试数据）。
  const upgraded = { ...local, agents: [{ ...local.agents[0]!, installed: '2.2.0', updateAvailable: false }, local.agents[1]!] }
  request.mockImplementation(async (_method, params) => {
    const { targetId, method } = params as { targetId: string; method: string }
    if (method === 'agent.updates') return targetId === 'local' ? upgraded : remote
    throw new Error(method)
  })
  await act(async () => finish({ ok: true, command: 'claude update', before: '2.1.0', after: '2.2.0', latest: '2.2.0' }))
  expect(host.querySelector('button[aria-label="有 2 个 CLI 更新可用"]')).not.toBeNull()
})

it('没有可用更新时不显示入口；停用的 Agent 不提示', async () => {
  const settings = defaultAppSettings()
  settings.agents = { local: { claude: { enabled: false }, codex: { enabled: false } } }
  useSettings.setState({ settings, loaded: true })
  useTargets.setState({ targets: [LOCAL_TARGET], states: { local: { id: 'local', state: 'ready' } } as never })
  request.mockResolvedValue(local)
  await act(() => root.render(<AgentCliUpdateStatus />))
  expect(request).toHaveBeenCalledWith('server.req', { targetId: 'local', method: 'agent.updates', params: {} })
  expect(host.querySelector('button')).toBeNull()
})

it('多条可执行时提供全部更新，确认框列出全部命令', async () => {
  request.mockImplementation(async (_method, params) => {
    const { targetId, method } = params as { targetId: string; method: string }
    if (method === 'agent.updates') return targetId === 'local' ? local : remote
    if (method === 'agent.update') return new Promise(() => {})
    throw new Error(method)
  })
  await act(() => root.render(<AgentCliUpdateStatus />))
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-label^="有 "]')!
  await act(() => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    trigger.click()
  })
  const popover = document.body.querySelector('[role="dialog"]')!
  // Homebrew 那条不能直接执行，不计入。
  const all = [...popover.querySelectorAll('button')].find((button) => button.textContent === '全部更新（2）')!
  await act(() => all.click())
  const dialog = [...document.body.querySelectorAll('[role="dialog"]')].at(-1)!
  expect(dialog.textContent).toContain('claude update')
  expect(dialog.textContent).toContain('npm install --global pi')
  expect(dialog.textContent).not.toContain('brew upgrade codex')
  const confirm = [...dialog.querySelectorAll('button')].find((button) => button.textContent === '全部更新（2）')!
  await act(() => confirm.click())
  expect(request).toHaveBeenCalledWith('server.req', { targetId: 'local', method: 'agent.update', params: { agent: 'claude' } })
  expect(request).toHaveBeenCalledWith('server.req', { targetId: 'ssh1', method: 'agent.update', params: { agent: 'pi' } })
  expect(host.querySelector('button[aria-label="正在更新 CLI"]')).not.toBeNull()
})
