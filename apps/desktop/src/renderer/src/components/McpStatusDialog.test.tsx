// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { CodexRpc, emptyState } from '@qn/codex-client'
import { LOCAL_TARGET } from '../../../shared/backendApi'
import { sessionKey } from '../lib/agents'
import { call } from '../lib/backend'
import { BackendCodexTransport } from '../lib/codexTransport'
import { useCodex } from '../store/codex'
import { useTargets } from '../store/targets'
import { McpStatusDialog } from './McpStatusDialog'
import { TooltipProvider } from './primitives'

vi.mock('../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/backend')>(),
  call: vi.fn(),
}))

it('pi 展示原生 MCP 文本，并提示运行中稍后刷新', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const transport = new BackendCodexTransport('local', 'pi', { send: vi.fn(), onRecv: () => () => {} })
  const rpc = new CodexRpc(transport)
  const request = vi.spyOn(rpc, 'request')
    .mockResolvedValueOnce({ available: false, reason: 'busy' })
    .mockResolvedValueOnce({ available: true, statusText: 'docs: connected, 2 tools' })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider>
      <McpStatusDialog targetId="local" agent="pi" rpc={rpc} threadId="thread" onClose={() => {}} />
    </TooltipProvider>))
    expect(document.body.textContent).toContain('请在当前轮次结束后刷新 MCP 状态')
    await act(() => document.querySelector<HTMLButtonElement>('button[aria-label="刷新 MCP 状态"]')!.click())
    expect(request).toHaveBeenLastCalledWith('qingcode/mcp/status', { threadId: 'thread' })
    expect(document.body.querySelector('pre')?.textContent).toBe('docs: connected, 2 tools')
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    vi.unstubAllGlobals()
  }
})

it('刷新失败仍显示上次的工具，确认后才在所属目标重新加载', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousTargets = useTargets.getState()
  const previousCodex = useCodex.getState()
  const agent = 'codex'
  const targetId = 'local'
  const key = sessionKey(targetId, agent)
  const transport = new BackendCodexTransport(targetId, agent, { send: vi.fn(), onRecv: () => () => {} })
  const rpc = new CodexRpc(transport)
  const request = vi.spyOn(rpc, 'request')
    .mockResolvedValueOnce({ data: [{ name: 'catalog', runtimeStatus: 'connected', pluginId: 'search@catalog',
      tools: { search: { name: 'search' } } }], nextCursor: null })
    .mockRejectedValueOnce(new Error('private test marker'))
    .mockResolvedValueOnce({ data: [], nextCursor: null })
  const reload = vi.mocked(call).mockResolvedValue({})
  useTargets.setState({ targets: [LOCAL_TARGET] })
  useCodex.setState({ sessions: { [key]: {
    key, targetId, agent, rpc, transport, state: emptyState(), threadsAwaitingResume: new Set(),
    opened: true, openedConfig: { directory: '/fixture/profile', accessModes: true, mcpReload: true },
    opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
  } } })

  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const button = (name: string) => Array.from(document.querySelectorAll('button'))
    .find((item) => item.textContent === name || item.getAttribute('aria-label') === name)!
  try {
    await act(() => root.render(<TooltipProvider>
      <McpStatusDialog targetId={targetId} agent={agent} rpc={rpc} threadId="thread" onClose={() => {}} />
    </TooltipProvider>))
    const details = document.querySelector('details')!
    expect(details.querySelector('summary')?.textContent).toBe('工具数 1')
    expect(details.textContent).toContain('search')
    expect(document.body.textContent).toContain('来源插件 search@catalog')

    await act(() => button('刷新 MCP 状态').click())
    expect(document.body.textContent).toContain('无法读取 MCP 服务状态')
    expect(document.body.textContent).toContain('上次读取的 MCP 状态')
    expect(document.body.textContent).toContain('来源插件 search@catalog')
    expect(document.body.textContent).not.toContain('private test marker')

    await act(() => button('重新加载 MCP 配置').click())
    expect(reload).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('此操作影响该进程已加载的全部对话')
    await act(() => button('确认重新加载').click())
    expect(reload).toHaveBeenCalledExactlyOnceWith('server.req', {
      targetId: 'local', method: 'codex.mcpReload', params: { codexHome: '/fixture/profile' },
    })
    expect(request).toHaveBeenCalledTimes(3)
    expect(document.body.textContent).toContain('当前对话没有 MCP 服务')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(previousTargets, true)
    useCodex.setState(previousCodex, true)
    reload.mockReset()
    vi.unstubAllGlobals()
  }
})
