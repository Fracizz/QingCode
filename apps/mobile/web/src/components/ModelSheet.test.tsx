// @vitest-environment jsdom
import { CodexRpc, emptyState, toModelOptions } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useApp } from '../store'
import { MobileCodexTransport } from '../transport'
import { ModelPicker } from './ModelSheet'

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
    expect(trigger.textContent).toBe('模型· 中')
    expect(trigger.title).toBe('模型 · 中')
    await act(() => trigger.click())

    const sheet = host.querySelector('dialog')!
    expect(sheet.textContent).not.toMatch(/Opus 5(?!\.)/)
    expect([...sheet.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual(['Opus 5.5'])

    await act(() => useApp.setState({ agentSettings: { defaultAgent: 'claude', agents: {} } }))
    expect(trigger.textContent).toBe('Opus 5· 中')
    expect(trigger.title).toBe('Opus 5 · 中')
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

it('旧网关尚未打开 Agent 或返回空模型列表时保留按钮，并可重试', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const dialog = HTMLDialogElement.prototype
  const methods = ['showModal', 'close'] as const
  for (const method of methods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  const initial = useApp.getState()
  const key = 'codex:local'
  const transport = new MobileCodexTransport('local', async () => undefined)
  const rpc = new CodexRpc(transport)
  const ensureOpen = vi.fn(async () => {
    useApp.setState({ sessions: { [key]: {
      key, targetId: 'local', agent: 'codex', rpc, transport, state: emptyState(), opened: true, opening: false,
      openError: null, lastSeq: null, resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(),
    } } })
    return true
  })
  const loadModels = vi.fn(async (_targetId, _agent, force = false) => {
    const models = force ? toModelOptions([{ model: 'gpt-5.5', isDefault: true }], 'codex') : []
    useApp.setState({ models: { [key]: { models, loading: false, error: null } } })
  })
  useApp.setState({ eventsConnected: true, sessions: {}, agentSettings: null, models: {}, ensureOpen, loadModels })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<ModelPicker targetId="local" agent="codex" />))
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="选择模型与推理强度"]')!
    expect(trigger.textContent).toBe('模型')
    expect(ensureOpen).not.toHaveBeenCalled()

    await act(() => trigger.click())
    expect(ensureOpen).toHaveBeenCalledWith('local', 'codex', { waitFor: 'agent' })
    expect(host.querySelector('dialog')?.textContent).toContain('暂无可选模型')
    await act(() => [...host.querySelectorAll<HTMLButtonElement>('dialog button')].find((button) => button.textContent === '完成')?.click())
    expect(host.querySelector('[aria-label="选择模型与推理强度"]')).toBe(trigger)

    await act(() => trigger.click())
    await act(() => host.querySelector<HTMLButtonElement>('dialog .qn-note-action')?.click())
    expect(loadModels).toHaveBeenLastCalledWith('local', 'codex', true)
    expect(host.querySelector('[role="option"]')?.textContent).toBe('gpt-5.5')
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    useApp.setState(initial)
    for (const method of methods) Reflect.deleteProperty(dialog, method)
    vi.unstubAllGlobals()
  }
})
