// @vitest-environment jsdom
import { toModelOptions } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { GatewayClient, setGateway } from '../client'
import { useApp, type AppState } from '../store'
import { closeTopSheet } from '../workspace'
import { NewSessionButton } from './NewSessionButton'

function setupPicker(newThread = vi.fn<AppState['newThread']>(), onCreated?: () => void, desktopAuth?: object) {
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
  const conn = { id: crypto.randomUUID(), name: '电脑', host: '192.0.2.1', port: 38500, fp: '', token: '', desktopName: '电脑', createdAt: 0 }
  const settings = { defaultAgent: 'codex', agents: {} } as const
  const gateway = new GatewayClient({ call: vi.fn(), onStream: () => () => {} })
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (_conn, method, request) => {
    if (method === 'mobile.agentAuth') {
      if (!desktopAuth) throw new Error('unknown_method')
      return desktopAuth as never
    }
    if (method === 'mobile.agents') return settings as never
    const { agent } = (request as { params: { agent: string } }).params
    const status = agent === 'codex' ? 'loggedIn' : agent === 'claude' ? 'apiKey' : 'configured'
    return { status } as never
  })
  setGateway(gateway)
  const project = { id: 'demo', name: 'Demo', path: '/demo', targetId: 'local', lastOpenedAt: 0 }
  return {
    rpc,
    newThread,
    render: () => act(() => {
      useApp.setState({ connections: [conn], activeId: conn.id, eventsConnected: true,
        targetStates: { local: { id: 'local', state: 'ready' } }, agentSettings: settings, agentAuth: {}, models: {}, newThread,
      })
      root.render(<NewSessionButton project={project} onCreated={onCreated} />)
    }),
    open: () => act(async () => host.querySelector('button')!.click()),
    async cleanup() {
      await act(() => root.unmount())
      host.remove()
      useApp.setState(previous, true)
      setGateway(null)
      for (const { name, original } of originals) {
        if (original) Object.defineProperty(prototype, name, original)
        else Reflect.deleteProperty(prototype, name)
      }
      vi.unstubAllGlobals()
    },
  }
}

it('直接显示配对电脑的认证状态，打开弹层无需目标探测', async () => {
  const { render, open, rpc, cleanup } = setupPicker(undefined, undefined, {
    codex: { status: 'loggedIn' }, claude: { status: 'apiKey' }, pi: { status: 'configured', provider: 'opencode-go-zen' },
  })
  try {
    await render()
    await open()
    const dialog = document.querySelector('dialog')!
    expect(dialog.textContent).toContain('已登录')
    expect(dialog.textContent).toContain('已配置 API key')
    expect(dialog.textContent).toContain('opencode-go-zen · 已配置认证')
    expect(rpc.mock.calls.filter(([, method]) => method === 'server.req')).toHaveLength(0)
    await act(() => useApp.setState({ models: {
      'pi:local': { models: toModelOptions([{ model: 'anthropic/model', isDefault: true }], 'pi'), loading: false, error: null },
    } }))
    expect(dialog.textContent).not.toContain('opencode-go-zen')
  } finally {
    await cleanup()
  }
})

it('手机只在手动检测时查询认证，重开显示上次结果，pi 按当前默认模型的提供方查询', async () => {
  const { rpc, newThread, render, open, cleanup } = setupPicker()
  const authCalls = () => rpc.mock.calls.filter(([, method]) => method === 'server.req').map(([, , request]) => request)
  const dialog = () => document.querySelector('dialog')!
  const close = () => act(() => dialog().querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click())
  const detect = () => act(async () => Array.from(dialog().querySelectorAll<HTMLButtonElement>('button'))
    .find((button) => button.textContent === '重新检测')!.click())
  const request = (agent: string, provider?: string) => ({
    targetId: 'local', method: 'agent.authStatus', params: { agent, ...(provider ? { provider } : {}), force: true },
  })
  try {
    await render()
    await open()
    expect(authCalls()).toEqual([])
    expect(dialog().textContent).not.toContain('已登录')
    expect(dialog().textContent).toContain('工具直接执行')

    await detect()
    expect(authCalls()).toEqual([request('codex'), request('claude')])
    expect(dialog().textContent).toContain('已登录')
    expect(dialog().textContent).toContain('已配置 API key')
    expect(dialog().textContent).toContain('无法确认认证状态')

    await act(() => useApp.setState({ models: {
      'pi:local': { models: toModelOptions([{ model: 'openai-codex/gpt-5', isDefault: true }], 'pi'), loading: false, error: null },
    } }))
    expect(authCalls()).toHaveLength(2)
    expect(dialog().textContent).not.toContain('无法确认认证状态')
    await detect()
    expect(authCalls().slice(2)).toEqual([request('codex'), request('claude'), request('pi', 'openai-codex')])
    expect(dialog().textContent).toContain('openai-codex · 已配置认证')

    await close()
    await open()
    expect(dialog().textContent).toContain('openai-codex · 已配置认证')
    expect(authCalls()).toHaveLength(5)
    expect(rpc.mock.calls.filter(([, method]) => method === 'mobile.agents')).toHaveLength(1)

    await act(() => useApp.setState({ models: {
      'pi:local': { models: toModelOptions([{ model: 'anthropic/claude-sonnet', isDefault: true }], 'pi'), loading: false, error: null },
    } }))
    expect(dialog().textContent).not.toContain('openai-codex · 已配置认证')
    expect(authCalls()).toHaveLength(5)

    await act(() => useApp.getState().handleGatewayEvent({ name: 'settings.defaultAgents', payload: {} }))
    await close()
    await open()
    expect(dialog().textContent).not.toContain('已登录')
    expect(authCalls()).toHaveLength(5)
    await detect()
    expect(authCalls().slice(5)).toEqual([request('codex'), request('claude'), request('pi', 'anthropic')])
    expect(dialog().textContent).toContain('anthropic · 已配置认证')
    expect(rpc.mock.calls.filter(([, method]) => method === 'mobile.agents')).toHaveLength(2)
    expect(newThread).not.toHaveBeenCalled()
  } finally {
    await cleanup()
  }
})

it('等待新建时可以关闭弹层并重试，迟到的成功结果不会关闭新弹层', async () => {
  const replies: Array<(created: boolean) => void> = []
  const newThread = vi.fn<AppState['newThread']>().mockImplementation(() => new Promise((resolve) => replies.push(resolve)))
  const onCreated = vi.fn()
  const { render, open, cleanup, rpc } = setupPicker(newThread, onCreated)
  const dialog = () => document.querySelector('dialog')
  const codex = () => Array.from(dialog()!.querySelectorAll<HTMLButtonElement>('button'))
    .find((button) => button.textContent?.includes('Codex'))!
  const start = () => act(() => codex().click())
  const signal = (attempt: number) => newThread.mock.calls[attempt]?.[3]
  try {
    await render()
    await open()
    await start()
    expect(dialog()?.textContent).toContain('正在新建对话…')
    expect(codex().disabled).toBe(true)

    await act(() => dialog()!.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click())
    expect(dialog()).toBeNull()
    expect(signal(0)?.aborted).toBe(true)

    await open()
    await start()
    expect(signal(1)?.aborted).toBe(false)
    await act(() => replies[0]!(true))
    expect(dialog()?.textContent).toContain('正在新建对话…')
    expect(onCreated).not.toHaveBeenCalled()

    await act(() => { expect(closeTopSheet()).toBe(true) })
    expect(dialog()).toBeNull()
    expect(signal(1)?.aborted).toBe(true)

    await open()
    await start()
    await act(() => replies[2]!(true))
    await act(() => replies[1]!(true))
    expect(dialog()).toBeNull()
    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls.some(([, method]) => method === 'server.req')).toBe(false)
  } finally {
    await cleanup()
  }
})
