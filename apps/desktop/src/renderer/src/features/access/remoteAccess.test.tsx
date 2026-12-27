// @vitest-environment jsdom
import { act, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { CodexRpc } from '@qn/codex-client'
import { Composer } from '../../components/Composer'
import { TooltipProvider } from '../../components/primitives'
import { sessionKey } from '../../lib/agents'
import * as backend from '../../lib/backend'
import { BackendCodexTransport } from '../../lib/codexTransport'
import { currentChatKey, useCodex } from '../../store/codex'
import { newSideChat } from '../../store/codexState'
import { useProjectTrust } from '../../store/projectTrust'
import { useProjects } from '../../store/projects'
import { getAccessSelection } from './accessModel'

it.each(['主聊', '侧聊'])('Hub 导入的未信任项目先确认信任，再在原 Codex %s 切换权限', async (panel) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const initial = useCodex.getState()
  const projects = useProjects.getState()
  const trust = useProjectTrust.getState()
  const targetId = 'direct-server'
  const threadId = 'existing'
  const parentThreadId = panel === '侧聊' ? 'parent' : threadId
  const agent = 'codex'
  const address = { targetId, threadId, agent } as const
  const project = { targetId, id: 'remote', path: '/work', name: '项目', trusted: false, lastOpenedAt: 0 }
  const key = sessionKey(targetId, agent)
  const transport = new BackendCodexTransport(targetId, agent, { send: vi.fn(), onRecv: () => () => {} })
  const rpc = new CodexRpc(transport)
  const saved = { ...project, trusted: true }
  const call = vi.spyOn(backend, 'call').mockResolvedValueOnce(saved).mockResolvedValueOnce([saved])
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const trigger = () => host.querySelector<HTMLButtonElement>('button[aria-label^="访问模式"]')!
  const press = () => act(() => {
    trigger().dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    trigger().click()
  })
  try {
    useProjects.setState({ byTarget: { [targetId]: { projects: [project], loading: false, error: null } } })
    trust.setTargetProjects(targetId, [project])
    useCodex.setState({
      currentTargetId: targetId, currentCwd: project.path, currentThreadId: parentThreadId, currentAgent: agent,
      sessions: { [key]: {
        key, targetId, agent, rpc, transport, opened: true, openedConfig: { directory: undefined, accessModes: true },
        opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null, threadsAwaitingResume: new Set(),
        state: { threads: { [threadId]: { id: threadId, items: [], status: 'idle', activeTurnId: null, pendingApprovals: [] } } },
      } },
    })
    const sideScope = panel === '侧聊' ? { key: currentChatKey(useCodex.getState()), targetId, cwd: project.path, threadId } : undefined
    if (sideScope) useCodex.setState({ sideChats: { [sideScope.key]: {
      ...newSideChat({ ...address, threadId: parentThreadId }, project.path), open: true, threadId,
    } } })
    const render = (sending: boolean) => act(() => root.render(<TooltipProvider>
      <Composer agent={agent} compact={!!sideScope} sideScope={sideScope} value="" onChange={vi.fn()} onSend={vi.fn()} onInterrupt={vi.fn()}
        suggestionBoundaryRef={createRef<HTMLDivElement>()} running={false} sending={sending} error={null} onClearError={vi.fn()} />
    </TooltipProvider>))
    await render(false)
    expect(trigger().ariaLabel).toContain('项目未信任')
    await press()
    expect(document.querySelector('[role="menu"]')).toBeNull()
    const dialog = () => document.querySelector('[role="dialog"]')
    expect(dialog()?.textContent).toContain(project.path)
    const choose = (label: string) => act(() => [...dialog()!.querySelectorAll('button')].find(b => b.textContent === label)!.click())
    await choose('暂不信任')
    expect(call).not.toHaveBeenCalled()
    // 迟到的旧菜单事件不能在后台留下提权选择。
    await act(() => useCodex.getState().setAccessMode(address, 0, 'fullAccess', sideScope?.key))
    expect(getAccessSelection(useCodex.getState().access, address)).toBe('inherit')
    await press()
    await choose('信任')
    expect(call).toHaveBeenNthCalledWith(1, 'projects.save', { id: project.id, targetId, path: project.path, name: project.name, trusted: true })
    expect(call).toHaveBeenNthCalledWith(2, 'projects.list', { targetId })
    expect(getAccessSelection(useCodex.getState().access, address)).toBe('inherit')
    await render(true)
    await press()
    expect(document.querySelector('[role="menu"]')).toBeNull()
    await render(false)
    await press()
    const select = (label: string) => act(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find(item => item.textContent === label)!.click())
    await select('替我批准')
    expect(trigger().ariaLabel).toContain('替我批准')
    expect(getAccessSelection(useCodex.getState().access, address)).toBe('auto')
    await press()
    await select('完全访问')
    expect(getAccessSelection(useCodex.getState().access, address)).toBe('auto')
    await choose('启用')
    expect(trigger().ariaLabel).toContain('完全访问')
    await press()
    await select('请求批准')
    expect(trigger().ariaLabel).toContain('请求批准')
    expect(getAccessSelection(useCodex.getState().access, address)).toBe('inherit')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState(initial, true)
    useProjects.setState(projects, true)
    useProjectTrust.setState(trust, true)
    rpc.dispose()
    transport.dispose()
    call.mockRestore()
    vi.unstubAllGlobals()
  }
})
