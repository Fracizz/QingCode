// @vitest-environment jsdom
import { toModelOptions } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useApp, type AppState } from '../store'
import { NewSessionButton } from './NewSessionButton'

it('新对话选择器只用默认模型的提供方检测 pi 认证，无需手动输入', async () => {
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
  const checkAgentAuth = vi.fn<AppState['checkAgentAuth']>().mockImplementation(async (_target, agent, provider) => {
    if (agent === 'codex') return 'loggedIn'
    if (agent === 'claude') return 'apiKey'
    return provider ? 'configured' : 'providerRequired'
  })
  const newThread = vi.fn<AppState['newThread']>()
  const project = { id: 'demo', name: 'Demo', path: '/demo', targetId: 'local', lastOpenedAt: 0 }
  try {
    await act(() => {
      useApp.setState({ activeId: 'desktop', eventsConnected: true, targetStates: { local: { id: 'local', state: 'ready' } },
        agentSettings: { defaultAgent: 'codex', agents: {} }, models: {}, checkAgentAuth, newThread,
        loadAgentSettings: async () => {},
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
    expect(checkAgentAuth.mock.calls.some(([, agent]) => agent === 'pi')).toBe(false)

    await act(() => useApp.setState({ models: {
      'pi:local': { models: toModelOptions([{ model: 'openai-codex/gpt-5', isDefault: true }], 'pi'), loading: false, error: null },
    } }))
    expect(dialog.textContent).toContain('openai-codex · 已配置认证')
    expect(checkAgentAuth.mock.calls.filter(([, agent]) => agent === 'pi')).toEqual([['local', 'pi', 'openai-codex']])
    expect(newThread).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(previous, true)
    for (const { name, original } of originals) {
      if (original) Object.defineProperty(prototype, name, original)
      else Reflect.deleteProperty(prototype, name)
    }
    vi.unstubAllGlobals()
  }
})
