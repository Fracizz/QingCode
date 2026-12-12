// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { publishProjectTerminals, useAgentTerminals } from '../agentTerminals'
import { useApp } from '../store'
import { closeTerminalLaunch, useTerminalLaunch } from '../terminalLaunch'
import { clearToasts, useToasts } from '../toast'
import type { Project } from '../types'
import { openWorkspaceThread, type WorkspaceThread } from '../workspace'
import { WorkspaceThreadRow } from './WorkspaceThreadRow'

const project: Project = { id: 'project', targetId: 'remote', name: 'demo', path: '/project', lastOpenedAt: 0 }
const thread: WorkspaceThread = {
  id: 'session', targetId: 'remote', projectId: 'project', agent: 'claude', title: '终端对话', preview: '', cwd: '/project', updatedAt: 0,
}

afterEach(() => {
  useAgentTerminals.setState({ projects: {} })
  closeTerminalLaunch()
  clearToasts()
})

it('Claude 行显示终端状态，打开时交给终端页核对当前会话', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useApp.getState()
  const openThread = vi.fn()
  useApp.setState({
    activeId: 'desktop', openThread,
    agentSettings: { defaultAgent: 'codex', defaultAgents: {}, agents: {}, agentTerminals: true, terminalEnabled: true },
  })
  publishProjectTerminals('desktop', project, [{
    termId: 'term-1', cwd: '/project', shell: 'claude', args: [], pid: 1, backend: 'python', supportsResize: true, alive: true,
    lastSeq: 0, cols: 80, rows: 24, startedAt: 0, agent: { kind: 'claude', sessionId: 'session' },
    status: { state: 'blocked', kind: 'permission', source: 'hook' },
  }])
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<WorkspaceThreadRow thread={thread} project={project} onOpen={() => void openWorkspaceThread(thread, project)} />))
    expect(host.querySelector('[aria-label="在终端中运行，点按转到终端"]')).not.toBeNull()
    expect(host.textContent).toContain('待审批')
    await act(() => host.querySelector<HTMLButtonElement>('.qn-thread-content')!.click())
    expect(openThread).not.toHaveBeenCalled()
    expect(useTerminalLaunch.getState().request).toMatchObject({ desktopId: 'desktop', project, launch: { kind: 'claude', from: 'session' } })

    await act(() => publishProjectTerminals('desktop', project, []))
    expect(host.querySelector('[aria-label="在终端中运行，点按转到终端"]')).toBeNull()
    closeTerminalLaunch()
    await act(() => host.querySelector<HTMLButtonElement>('.qn-thread-content')!.click())
    expect(useTerminalLaunch.getState().request).toMatchObject({ desktopId: 'desktop', project, launch: { kind: 'claude', from: 'session' } })
    expect(openThread).not.toHaveBeenCalled()

    closeTerminalLaunch()
    await act(() => useApp.setState({ agentSettings: null }))
    await act(() => host.querySelector<HTMLButtonElement>('.qn-thread-content')!.click())
    expect(useTerminalLaunch.getState().request).toBeNull()
    expect(useToasts.getState().items.at(-1)?.message).toContain('请在电脑上开启手机终端')
    expect(openThread).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
    host.remove()
    useApp.setState(previous, true)
    vi.unstubAllGlobals()
  }
})
