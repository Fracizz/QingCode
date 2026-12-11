// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { publishProjectTerminals, useAgentTerminals } from '../agentTerminals'
import { useApp } from '../store'
import { useTerminalLaunch } from '../terminalLaunch'
import type { Project } from '../types'
import type { WorkspaceThread } from '../workspace'
import { WorkspaceThreadRow } from './WorkspaceThreadRow'

const project: Project = { id: 'project', targetId: 'remote', name: 'demo', path: '/project', lastOpenedAt: 0 }
const thread: WorkspaceThread = {
  id: 'session', targetId: 'remote', projectId: 'project', agent: 'claude', title: '终端对话', preview: '', cwd: '/project', updatedAt: 0,
}

afterEach(() => {
  useAgentTerminals.setState({ projects: {} })
  useTerminalLaunch.setState({ request: null })
})

it('会话在 Agent 终端里运行时标出终端并转到该终端，不按对话打开', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  useApp.setState({ activeId: 'desktop' })
  publishProjectTerminals('desktop', project, [{
    termId: 'term-1', cwd: '/project', shell: 'claude', args: [], pid: 1, backend: 'python', supportsResize: true, alive: true,
    lastSeq: 0, cols: 80, rows: 24, startedAt: 0, agent: { kind: 'claude', sessionId: 'session' },
    status: { state: 'blocked', kind: 'permission', source: 'hook' },
  }])
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onOpen = vi.fn()
  try {
    await act(() => root.render(<WorkspaceThreadRow thread={thread} project={project} onOpen={onOpen} />))
    expect(host.querySelector('[aria-label="在终端中运行，点按转到终端"]')).not.toBeNull()
    expect(host.textContent).toContain('待审批')
    await act(() => host.querySelector<HTMLButtonElement>('.qn-thread-content')!.click())
    expect(onOpen).not.toHaveBeenCalled()
    expect(useTerminalLaunch.getState().request).toMatchObject({ desktopId: 'desktop', project, focus: 'term-1' })

    // 终端结束后：Claude 只在终端运行，点按在终端里续接原会话，仍不按对话打开。
    await act(() => publishProjectTerminals('desktop', project, []))
    expect(host.querySelector('[aria-label="在终端中运行，点按转到终端"]')).toBeNull()
    useApp.setState({ agentSettings: { defaultAgent: 'codex', defaultAgents: {}, agents: {}, agentTerminals: true, terminalEnabled: true } as never })
    await act(() => host.querySelector<HTMLButtonElement>('.qn-thread-content')!.click())
    expect(onOpen).not.toHaveBeenCalled()
    expect(useTerminalLaunch.getState().request).toMatchObject({ desktopId: 'desktop', project, launch: { kind: 'claude', from: 'session' } })
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})
