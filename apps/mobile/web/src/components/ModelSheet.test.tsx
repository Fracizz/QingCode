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
