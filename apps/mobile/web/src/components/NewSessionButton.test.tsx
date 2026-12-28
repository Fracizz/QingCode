// @vitest-environment jsdom
import { toModelOptions } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { MobileAgentSettings } from '../agents'
import { GatewayClient, setGateway } from '../client'
import { useApp, type AppState } from '../store'
import { closeTerminalLaunch, useTerminalLaunch } from '../terminalLaunch'
import { closeTopSheet } from '../workspace'
import { NewSessionButton } from './NewSessionButton'

function setupPicker(openLocalDraft = vi.fn<AppState['openLocalDraft']>(), onCreated?: () => void, desktopAuth?: object) {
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
  const settings: MobileAgentSettings = { defaultAgent: 'codex', agents: {} }
  const gateway = new GatewayClient({ call: vi.fn(), onStream: () => () => {} })
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (_conn, method, request) => {
    if (method === 'mobile.agentAuth') {
      if (!desktopAuth) throw new Error('unknown_method')
      return desktopAuth as never
    }
    if (method === 'mobile.term.open') return { termId: 'new' } as never
    if (method === 'mobile.agents') return settings as never
    const { agent } = (request as { params: { agent: string } }).params
    const status = agent === 'codex' ? 'loggedIn' : agent === 'claude' ? 'apiKey' : 'configured'
    return { status } as never
  })
  setGateway(gateway)
  const project = { id: 'demo', name: 'Demo', path: '/demo', targetId: 'local', lastOpenedAt: 0 }
  return {
    rpc,
    settings,
    openLocalDraft,
    render: (chooseProject = false) => act(() => {
      useApp.setState({ connections: [conn], activeId: conn.id, eventsConnected: true,
        targetStates: { local: { id: 'local', state: 'ready' } }, agentSettings: settings, agentAuth: {}, models: {}, openLocalDraft,
      })
      root.render(chooseProject
        ? <NewSessionButton projects={[project, { ...project, id: 'other', name: '其他项目', targetId: 'remote' }]} onCreated={onCreated} />
        : <NewSessionButton project={project} onCreated={onCreated} />)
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

it.each(['codex', 'claude', 'pi'] as const)('只有 %s 可点时直接进入草稿，不弹出选择框', async (agent) => {
  const onCreated = vi.fn()
  const { render, open, settings, openLocalDraft, cleanup, rpc } = setupPicker(undefined, onCreated)
  settings.agents.local = {
    codex: { enabled: agent === 'codex' },
    // 没开手机终端时，启用但只能在终端运行的 Claude 仍会出现在列表中。
    claude: { enabled: true, terminalView: agent === 'claude' ? 'sdk' : 'chat' },
    pi: { enabled: agent === 'pi' },
  }
  openLocalDraft.mockResolvedValue(true)
  const show = vi.spyOn(HTMLDialogElement.prototype, 'showModal')
  try {
    await render()
    await open()
    expect(openLocalDraft).toHaveBeenCalledTimes(1)
    expect(openLocalDraft.mock.calls[0]?.[0]).toBe(agent)
    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(show).not.toHaveBeenCalled()
    expect(rpc.mock.calls.map(([, method]) => method)).toEqual(['mobile.agents'])
  } finally {
    show.mockRestore()
    await cleanup()
  }
})

it('先选项目，再按该项目所在目标的唯一选项打开', async () => {
  const { render, open, settings, openLocalDraft, cleanup } = setupPicker()
  settings.agents.remote = { codex: { enabled: false } }
  openLocalDraft.mockResolvedValue(true)
  try {
    await render(true)
    await open()
    expect(openLocalDraft).not.toHaveBeenCalled()
    const project = [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((item) => item.textContent?.includes('其他项目'))!
    await act(() => project.click())
    expect(openLocalDraft.mock.calls[0]?.[0]).toBe('pi')
    expect(openLocalDraft.mock.calls[0]?.[1].project.id).toBe('other')
    expect(document.querySelector('dialog')).toBeNull()
  } finally {
    await cleanup()
  }
})

it('离线时不启动终端，直接打开唯一可用的普通草稿', async () => {
  const { render, open, settings, openLocalDraft, rpc, cleanup } = setupPicker()
  settings.agentTerminals = true
  settings.agents.local = { pi: { enabled: false } }
  openLocalDraft.mockResolvedValue(true)
  try {
    await render()
    await act(() => useApp.setState({ eventsConnected: false }))
    await open()
    expect(openLocalDraft.mock.calls[0]?.[0]).toBe('codex')
    expect(rpc).not.toHaveBeenCalled()
  } finally {
    await cleanup()
  }
})

it('唯一选项是 Claude 终端聊天时只启动一次终端', async () => {
  const { render, open, settings, openLocalDraft, rpc, cleanup } = setupPicker()
  settings.agentTerminals = true
  settings.agents.local = { codex: { enabled: false }, pi: { enabled: false } }
  try {
    await render()
    await open()
    expect(rpc.mock.calls.filter(([, method]) => method === 'mobile.term.open')).toHaveLength(1)
    expect(useTerminalLaunch.getState().request?.launch).toEqual({ kind: 'claude', newChat: true })
    expect(openLocalDraft).not.toHaveBeenCalled()
    expect(document.querySelector('dialog')).toBeNull()
  } finally {
    closeTerminalLaunch()
    await cleanup()
  }
})

it('读取设置期间不把临时的 Codex 当成唯一选项，出现多个选项后不自动跳转', async () => {
  const { render, open, openLocalDraft, cleanup } = setupPicker()
  const pending = Promise.withResolvers<void>()
  try {
    await render()
    await act(() => useApp.setState({ agentSettings: null, loadAgentSettings: () => pending.promise }))
    await open()
    expect(openLocalDraft).not.toHaveBeenCalled()
    await act(async () => {
      useApp.setState({ agentSettings: { defaultAgent: 'pi', agents: {} } })
      pending.resolve()
    })
    expect(document.querySelector('dialog')?.textContent).toContain('Codex')
    await act(() => useApp.setState({ agentSettings: { defaultAgent: 'pi', agents: { local: { codex: { enabled: false } } } } }))
    expect(openLocalDraft).not.toHaveBeenCalled()
  } finally {
    await cleanup()
  }
})

it('只有一个 Agent 但还有可用预设时保留选择', async () => {
  const { render, open, settings, openLocalDraft, cleanup } = setupPicker()
  settings.agents.local = { pi: { enabled: false } }
  settings.agentPresets = { local: [{ id: 'a', name: '我的预设', agent: 'codex', model: null, effort: null, accessMode: 'default' }] }
  try {
    await render()
    await open()
    expect(document.querySelector('dialog')?.textContent).toContain('我的预设')
    expect(openLocalDraft).not.toHaveBeenCalled()
  } finally {
    await cleanup()
  }
})

it('没有可选 Agent 时显示原因', async () => {
  const { render, open, settings, openLocalDraft, cleanup } = setupPicker()
  settings.agents.local = { pi: { enabled: false }, codex: { enabled: false } }
  try {
    await render()
    await open()
    expect(document.querySelector('dialog')?.textContent).toContain('只在终端中运行')
    expect(openLocalDraft).not.toHaveBeenCalled()
  } finally {
    await cleanup()
  }
})

it('直接打开失败后允许手动重试', async () => {
  const { render, open, settings, openLocalDraft, cleanup } = setupPicker()
  settings.agents.local = { pi: { enabled: false } }
  openLocalDraft.mockResolvedValueOnce(false).mockResolvedValue(true)
  try {
    await render()
    await open()
    expect(document.querySelector('dialog')?.textContent).toContain('无法新建对话')
    const button = [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((item) => item.textContent?.includes('Codex'))!
    await act(() => button.click())
    expect(openLocalDraft).toHaveBeenCalledTimes(2)
    expect(document.querySelector('dialog')).toBeNull()
  } finally {
    await cleanup()
  }
})

it.each([undefined, 'chat', 'terminal'] as const)('Claude 新对话按设置 %s 决定是否标记终端聊天来源', async (terminalView) => {
  const { render, open, rpc, cleanup } = setupPicker(undefined, undefined, { claude: { status: 'apiKey' } })
  try {
    await render()
    await open()
    await act(() => useApp.setState({ agentSettings: {
      defaultAgent: 'claude', agentTerminals: true, agents: { local: { claude: { enabled: true, terminalView } } },
    } }))
    const button = [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((item) => item.textContent?.includes('Claude'))!
    await act(() => button.click())
    // TerminalLauncher 尚未挂载，已开始创建。
    expect(rpc.mock.calls.filter(([, method]) => method === 'mobile.term.open')).toHaveLength(1)
    await expect(useTerminalLaunch.getState().request?.opening).resolves.toMatchObject({ termId: 'new' })
    expect(useTerminalLaunch.getState().request?.launch).toEqual(terminalView === 'terminal' ? { kind: 'claude' } : { kind: 'claude', newChat: true })
  } finally {
    closeTerminalLaunch()
    await cleanup()
  }
})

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

it('手机复用持久化记录，只补查变化的提供方，手动检测合并连点', async () => {
  const { rpc, render, open, cleanup } = setupPicker()
  const authCalls = () => rpc.mock.calls.filter(([, method]) => method === 'server.req')
  const dialog = () => document.querySelector('dialog')!
  try {
    await render()
    await open()
    expect(authCalls()).toHaveLength(2)
    expect(dialog().textContent).toContain('已登录')
    await act(() => dialog().querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click())
    // 模拟页面重新载入，只能从持久化记录恢复。
    useApp.setState({ agentAuth: {} })
    await open()
    expect(authCalls()).toHaveLength(2)
    expect(dialog().textContent).toContain('已配置 API key')

    await act(() => useApp.setState({ models: {
      'pi:local': { models: toModelOptions([{ model: 'anthropic/claude-sonnet', isDefault: true }], 'pi'), loading: false, error: null },
    } }))
    expect(authCalls()).toHaveLength(3)
    expect(authCalls().at(-1)?.[2]).toMatchObject({ params: { agent: 'pi', provider: 'anthropic' } })
    expect(dialog().textContent).toContain('anthropic · 已配置认证')

    const detect = () => useApp.getState().detectAgentAuth('local', 'anthropic')
    await act(async () => { await Promise.all([detect(), detect()]); await detect() })
    expect(authCalls()).toHaveLength(6)
    expect(authCalls().slice(-3).every(([, , req]) => (req as { params: { force?: boolean } }).params.force)).toBe(true)
  } finally {
    await cleanup()
  }
})

it('变更 Agent 程序配置时仅补查对应 Agent', async () => {
  const { rpc, render, open, cleanup } = setupPicker(undefined, undefined, {})
  try {
    await render()
    await open()
    rpc.mockClear()
    await act(() => useApp.setState({ agentSettings: {
      defaultAgent: 'codex', agents: { local: { claude: { enabled: true, runtimeId: 'changed' } } },
    } }))
    const probes = rpc.mock.calls.filter(([, method]) => method === 'server.req')
    expect(probes.map(([, , request]) => request)).toEqual([{
      targetId: 'local', method: 'agent.authStatus', params: { agent: 'claude' },
    }])
  } finally {
    await cleanup()
  }
})

it('检测出错保留上次结果，提示手动重试', async () => {
  const { rpc, render, open, cleanup } = setupPicker(undefined, undefined, {
    codex: { status: 'loggedIn' }, claude: { status: 'apiKey' },
  })
  try {
    await render()
    await open()
    rpc.mockRejectedValue(new Error('timeout'))
    await act(() => useApp.getState().detectAgentAuth('local'))
    expect(document.querySelector('dialog')?.textContent).toContain('上次检测：已登录')
    expect(document.querySelector('dialog')?.textContent).toContain('可点「重新检测」')
    const total = rpc.mock.calls.length
    await act(() => useApp.getState().loadLastAgentAuth('local'))
    expect(rpc.mock.calls).toHaveLength(total)
  } finally {
    await cleanup()
  }
})

it('已登录的 Agent 新建遇到连接错误时只显示连接原因', async () => {
  const newThread = vi.fn<AppState['openLocalDraft']>().mockImplementation(async () => {
    useApp.setState({ error: '新建对话超时，请检查电脑连接后重试' })
    return false
  })
  const { render, open, cleanup } = setupPicker(newThread, undefined, {
    codex: { status: 'loggedIn' }, claude: { status: 'apiKey' },
  })
  try {
    await render()
    await open()
    const dialog = document.querySelector('dialog')!
    const codex = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent?.includes('Codex'))!
    await act(() => codex.click())
    expect(dialog.textContent).toContain('已登录')
    expect(dialog.textContent).toContain('新建对话超时，请检查电脑连接后重试')
    expect(dialog.textContent).not.toContain('可点「重新检测」')
    expect(codex.disabled).toBe(false)
  } finally {
    await cleanup()
  }
})

it('等待新建时可以关闭弹层并重试，迟到的成功结果不会关闭新弹层', async () => {
  const replies: Array<(created: boolean) => void> = []
  const newThread = vi.fn<AppState['openLocalDraft']>().mockImplementation(() => new Promise((resolve) => replies.push(resolve)))
  const onCreated = vi.fn()
  const { render, open, cleanup, rpc } = setupPicker(newThread, onCreated, { codex: { status: 'loggedIn' }, claude: { status: 'apiKey' } })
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
