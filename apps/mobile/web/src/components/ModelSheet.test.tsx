// @vitest-environment jsdom
import { CodexRpc, emptyState, toModelOptions } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { createGateway, setGateway } from '../client'
import { useApp } from '../store'
import { MobileCodexTransport } from '../transport'
import { ModelPicker } from './ModelSheet'

it('区分同名的 OpenCode 与 OpenCode Go 模型，并按提供方完整 ID 选择', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const dialog = HTMLDialogElement.prototype
  const methods = ['showModal', 'close'] as const
  for (const method of methods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  const initial = useApp.getState()
  const paid = 'opencode/deepseek-v4.1-flash'
  const go = 'opencode-go/deepseek-v4.1-flash'
  const setModelPrefs = vi.fn()
  useApp.setState({
    selectedThreadId: null, selectedLocalDraftId: null, eventsConnected: false, sessions: {},
    agentSettings: null,
    models: { 'pi:local': { models: toModelOptions([
      { model: paid, displayName: 'DeepSeek V4.1 Flash' },
      { model: go, displayName: 'DeepSeek V4.1 Flash', isDefault: true },
    ], 'pi'), loading: false, error: null } },
    modelPrefs: { pi: { model: paid, effort: null, serviceTier: null } },
    setModelPrefs,
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<ModelPicker targetId="local" agent="pi" open />))
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="选择模型与推理强度"]')!
    expect(trigger.title).toBe('opencode / DeepSeek V4.1 Flash')
    const options = [...host.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    expect(options.map((option) => option.textContent)).toEqual([
      'opencode / DeepSeek V4.1 Flash', 'opencode-go / DeepSeek V4.1 Flash',
    ])
    expect(options[0]?.getAttribute('aria-selected')).toBe('true')
    await act(() => options[1]?.click())
    expect(setModelPrefs).toHaveBeenCalledExactlyOnceWith('local', 'pi', expect.objectContaining({ model: go }), null)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(initial)
    for (const method of methods) Reflect.deleteProperty(dialog, method)
    vi.unstubAllGlobals()
  }
})

it('手机模型按钮和候选列表隐藏模型名，取消隐藏后恢复显示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const dialog = HTMLDialogElement.prototype
  const methods = ['showModal', 'close'] as const
  for (const method of methods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  const initial = useApp.getState()
  const key = 'claude:local'
  const transport = new MobileCodexTransport('local', async () => undefined, 'claude')
  const rpc = new CodexRpc(transport)
  useApp.setState({
    selectedThreadId: null,
    selectedLocalDraftId: null,
    sessions: { [key]: {
      key, targetId: 'local', agent: 'claude', rpc, transport, state: emptyState(), opened: true, opening: false,
      openError: null, lastSeq: null, resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(),
    } },
    models: { [key]: { models: toModelOptions([
      { model: 'opus', displayName: 'Opus 5.5', isDefault: true },
      { model: 'claude-opus-5', displayName: 'Opus 5' },
    ], 'claude'), loading: false, error: null } },
    modelPrefs: { claude: { model: 'claude-opus-5', effort: 'medium', serviceTier: null } },
    agentSettings: { defaultAgent: 'claude', agents: {}, hiddenModels: { claude: ['claude-opus-5'] } },
    loadModels: vi.fn().mockResolvedValue(undefined),
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<ModelPicker targetId="local" agent="claude" />))
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="选择模型与推理强度"]')!
    // 隐藏只影响候选列表，正在使用的模型照常显示名称。
    expect(trigger.firstElementChild?.textContent).toBe('Opus 5')
    expect(trigger.querySelector('.qn-composer-effort')?.textContent).toBe('中')
    expect(trigger.title).toBe('Opus 5 · 推理强度 · 中')
    await act(() => trigger.click())

    const sheet = host.querySelector('dialog')!
    expect([...sheet.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual(['Opus 5.5'])

    await act(() => useApp.setState({ agentSettings: { defaultAgent: 'claude', agents: {} } }))
    expect(trigger.firstElementChild?.textContent).toBe('Opus 5')
    expect(trigger.title).toBe('Opus 5 · 推理强度 · 中')
    expect(sheet.querySelector('[role="option"][aria-selected="true"]')?.textContent).toBe('Opus 5')
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    useApp.setState(initial)
    for (const method of methods) Reflect.deleteProperty(dialog, method)
    vi.unstubAllGlobals()
  }
})

it('Claude SDK 对话开启快速模式前确认费用，取消时不改选择', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const dialog = HTMLDialogElement.prototype
  const methods = ['showModal', 'close'] as const
  for (const method of methods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  const initial = useApp.getState()
  const key = 'claude:local'
  const transport = new MobileCodexTransport('local', async () => undefined, 'claude')
  const rpc = new CodexRpc(transport)
  const setModelPrefs = vi.fn()
  useApp.setState({
    selectedThreadId: null,
    selectedLocalDraftId: null,
    eventsConnected: true,
    sessions: { [key]: {
      key, targetId: 'local', agent: 'claude', rpc, transport, state: emptyState(), opened: true, opening: false,
      openError: null, lastSeq: null, resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(),
    } },
    models: { [key]: { models: toModelOptions([
      { model: 'opus', displayName: 'Opus 5.5', isDefault: true, serviceTiers: [{ id: 'fast', name: 'Fast' }] },
    ], 'claude'), loading: false, error: null } },
    modelPrefs: {},
    loadModels: vi.fn().mockResolvedValue(undefined),
    setModelPrefs,
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const click = (text: string) => act(() => [...host.querySelectorAll('button')].find((item) => item.textContent === text)!.click())
  const open = () => act(() => host.querySelector<HTMLButtonElement>('[aria-label="选择模型与推理强度"]')!.click())
  try {
    await act(() => root.render(<ModelPicker targetId="local" agent="claude" />))
    await open()
    await click('快速')
    expect(host.textContent).toContain('可能额外计费')
    await click('取消')
    expect(setModelPrefs).not.toHaveBeenCalled()
    await open()
    await click('快速')
    await click('确认切换')
    expect(setModelPrefs).toHaveBeenCalledExactlyOnceWith('local', 'claude', expect.objectContaining({ serviceTier: 'fast' }), null)
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    useApp.setState(initial)
    for (const method of methods) Reflect.deleteProperty(dialog, method)
    vi.unstubAllGlobals()
  }
})

it.each(['重新打开', '点重试', '事件流重连'])('旧网关通过事件流返回模型，%s后能重新读取', async (retry) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const dialog = HTMLDialogElement.prototype
  const methods = ['showModal', 'close'] as const
  for (const method of methods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  const initial = useApp.getState()
  const key = 'codex:local'
  const connection = { id: 'legacy-desktop', name: '测试电脑', host: 'localhost', port: 38500,
    fp: 'a'.repeat(64), token: 'mock-token', desktopName: '测试电脑', createdAt: 0 }
  const gateway = createGateway()
  let modelRequests = 0
  let interruptedRequest: string | undefined
  const respondModels = (id: string, data: { model: string; isDefault: boolean }[]) => {
    useApp.getState().handleGatewayEvent({ name: 'codex.recv', payload: {
      targetId: 'local', seq: null, msg: { id, result: { data, nextCursor: null } },
    } })
  }
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async <T,>(_connection: unknown, method: string, value: unknown) => {
    const params = value as { method?: string; msg?: { id: string; method: string }; replyViaHttp?: boolean }
    if (method === 'server.req' && ['codex.open', 'codex.attach'].includes(params.method ?? '')) {
      return { lastSeq: 0 } as T
    }
    if (method === 'codex.send' && params.msg?.method === 'model/list') {
      expect(params.replyViaHttp).toBeUndefined()
      modelRequests++
      // 旧网关的 HTTP 确认没有模型数据。断线时，该次事件回复也可能丢失。
      if (retry === '事件流重连' && modelRequests === 1) interruptedRequest = params.msg.id
      else respondModels(params.msg.id, modelRequests === 1 ? [] : [{ model: 'gpt-5.5', isDefault: true }])
    }
    return null as T
  })
  setGateway(gateway)
  useApp.setState({ activeId: connection.id, connections: [connection], eventsConnected: true,
    sessions: {}, agentSettings: null, models: {}, refreshRateLimits: vi.fn().mockResolvedValue(undefined) })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<ModelPicker targetId="local" agent="codex" />))
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="选择模型与推理强度"]')!
    expect(trigger.textContent).toBe('模型')
    expect(rpc).not.toHaveBeenCalled()

    await act(() => trigger.click())
    expect(rpc).toHaveBeenCalledWith(connection, 'server.req', {
      targetId: 'local', method: 'codex.open', params: { agent: 'codex' },
    })
    expect(modelRequests).toBe(1)
    if (retry === '事件流重连') {
      expect(host.querySelector('dialog')?.textContent).toContain('正在加载模型')
      await act(() => useApp.setState({ eventsConnected: false }))
      expect(useApp.getState().models[key]?.loading).toBe(false)
      await act(() => useApp.setState({ eventsConnected: true }))
    } else {
      expect(host.querySelector('dialog')?.textContent).toContain('暂无可选模型')
      if (retry === '重新打开') {
        const done = [...host.querySelectorAll<HTMLButtonElement>('dialog button')].find((button) => button.textContent === '完成')
        await act(() => done!.click())
        expect(host.querySelector('[aria-label="选择模型与推理强度"]')).toBe(trigger)
        await act(() => trigger.click())
      } else {
        await act(() => host.querySelector<HTMLButtonElement>('dialog .qn-note-action')!.click())
      }
    }
    expect(modelRequests).toBe(2)
    if (interruptedRequest) {
      const id = interruptedRequest
      await act(() => respondModels(id, [{ model: 'old-model', isDefault: true }]))
    }
    expect(host.querySelector('[role="option"]')?.textContent).toBe('gpt-5.5')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.getState().sessions[key]?.rpc.dispose()
    useApp.setState(initial)
    setGateway(null)
    for (const method of methods) Reflect.deleteProperty(dialog, method)
    vi.unstubAllGlobals()
  }
})
