// @vitest-environment jsdom
import { toModelOptions } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { GatewayClient, setGateway } from '../client'
import { useApp, type AppState } from '../store'
import { NewSessionButton } from './NewSessionButton'

it('新对话选择器重开复用认证状态，pi 按默认模型的提供方查询', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const prototype = HTMLDialogElement.prototype
  const methods = {
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  }
  const originals = Object.entries(methods).map(([name, value]) => {
    const original = Object.getOwnPropertyDescriptor(prototype, name)
    Object.defineProperty(prototype, name, { configurable: true, value })
    return { name, original }
  })
  const previous = useApp.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const conn = { id: 'desktop', name: '电脑', host: '192.0.2.1', port: 38500, fp: '', token: '', desktopName: '电脑', createdAt: 0 }
  const settings = { defaultAgent: 'codex', agents: {} } as const
  const gateway = new GatewayClient({ call: vi.fn(), onStream: () => () => {} })
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (_conn, method, request) => {
    if (method === 'mobile.agents') return settings as never
    const { agent } = (request as { params: { agent: string } }).params
    const status = agent === 'codex' ? 'loggedIn' : agent === 'claude' ? 'apiKey' : 'configured'
    return { status } as never
  })
  const authCalls = () => rpc.mock.calls.filter(([, method]) => method === 'server.req').map(([, , request]) => request)
  setGateway(gateway)
  const newThread = vi.fn<AppState['newThread']>()
  const project = { id: 'demo', name: 'Demo', path: '/demo', targetId: 'local', lastOpenedAt: 0 }
  try {
    await act(() => {
      useApp.setState({ connections: [conn], activeId: conn.id, eventsConnected: true,
        targetStates: { local: { id: 'local', state: 'ready' } }, agentSettings: settings, models: {}, newThread,
      })
      root.render(<NewSessionButton project={project} />)
    })
    await act(() => host.querySelector('button')!.click())
    const dialog = document.querySelector('dialog')!
    expect(dialog.textContent).toContain('已登录')
    expect(dialog.textContent).toContain('已配置 API key')
    expect(dialog.textContent).toContain('无法确认认证状态')
    expect(dialog.textContent).toContain('工具直接执行')
    expect(dialog.querySelector('form')).toBeNull()
    expect(authCalls()).toEqual([
      { targetId: 'local', method: 'agent.authStatus', params: { agent: 'codex' } },
      { targetId: 'local', method: 'agent.authStatus', params: { agent: 'claude' } },
    ])

    await act(() => useApp.setState({ models: {
      'pi:local': { models: toModelOptions([{ model: 'openai-codex/gpt-5', isDefault: true }], 'pi'), loading: false, error: null },
    } }))
    expect(dialog.textContent).toContain('openai-codex · 已配置认证')
    expect(authCalls()[2]).toEqual({ targetId: 'local', method: 'agent.authStatus', params: { agent: 'pi', provider: 'openai-codex' } })

    await act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click())
    await act(() => host.querySelector('button')!.click())
    expect(document.querySelector('dialog')!.textContent).toContain('openai-codex · 已配置认证')
    expect(authCalls()).toHaveLength(3)
    expect(rpc.mock.calls.filter(([, method]) => method === 'mobile.agents')).toHaveLength(1)

    await act(() => useApp.setState({ models: {
      'pi:local': { models: toModelOptions([{ model: 'anthropic/claude-sonnet', isDefault: true }], 'pi'), loading: false, error: null },
    } }))
    expect(authCalls()).toHaveLength(4)
    expect(authCalls()[3]).toEqual({ targetId: 'local', method: 'agent.authStatus', params: { agent: 'pi', provider: 'anthropic' } })

    await act(() => useApp.getState().handleGatewayEvent({ name: 'settings.defaultAgents', payload: {} }))
    await act(() => document.querySelector<HTMLButtonElement>('dialog button[aria-label="关闭"]')!.click())
    await act(() => host.querySelector('button')!.click())
    expect(authCalls()).toHaveLength(7)
    expect(rpc.mock.calls.filter(([, method]) => method === 'mobile.agents')).toHaveLength(2)
    expect(newThread).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(previous, true)
    setGateway(null)
    for (const { name, original } of originals) {
      if (original) Object.defineProperty(prototype, name, original)
      else Reflect.deleteProperty(prototype, name)
    }
    vi.unstubAllGlobals()
  }
})
