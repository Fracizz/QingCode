// @vitest-environment jsdom
import { saveTerminalDraft } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LOCAL_TARGET, type Project } from '../../../shared/backendApi'
import { TooltipProvider } from '../components/primitives'
import { ProjectTree } from '../components/shell/ProjectTree'
import { ThreadRow } from '../components/shell/ThreadRow'
import { useAgentTerminals } from '../features/terminal/agentTerminals'
import { terminalDraftKey } from '../features/terminal/terminalChatDraft'
import { useTerminalSideChats } from '../features/terminal/terminalSideChats'
import { emptyThreadPrefs } from '../lib/threadPrefs'
import { useCodex } from './codex'
import { composerDraftKey } from './codexState'
import { draftExcerpt, publishMainDrafts, rememberNewChatAgent } from './draftMarks'
import { useProjects } from './projects'
import { useTargets } from './targets'
import { useThreadPrefs } from './threadPrefs'

const targetId = LOCAL_TARGET.id
const cwd = '/work'
const stores = [useCodex, useProjects, useTargets, useThreadPrefs, useAgentTerminals, useTerminalSideChats] as const
const initial = stores.map((store) => store.getState())
let host: HTMLElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => {
    root.unmount()
    publishMainDrafts({})
  })
  host.remove()
  stores.forEach((store, index) => (store.setState as (state: unknown, replace: true) => void)(initial[index], true))
  sessionStorage.clear()
  vi.unstubAllGlobals()
})

const marks = () => host.querySelectorAll('[role="img"][aria-label="有未发送的草稿"]')
const threadDraft = (agent: 'codex' | 'claude' | 'pi', threadId: string) =>
  composerDraftKey({ currentTargetId: targetId, currentCwd: cwd, currentAgent: agent, currentThreadId: threadId })

it.each(['codex', 'claude', 'pi'] as const)('marks the %s chat that holds an unsent draft, except while it is open', async (agent) => {
  const render = (current: boolean, activity?: 'completed') => act(() => root.render(<TooltipProvider>
    <ThreadRow thread={{ id: 'a', title: 'A', preview: '', cwd, updatedAt: 1, agent, activity }} targetId={targetId} current={current} onActivate={() => {}} />
  </TooltipProvider>))
  await render(false)
  expect(marks()).toHaveLength(0)
  await act(() => publishMainDrafts({ [threadDraft(agent, 'other')]: 'x' }))
  expect(marks()).toHaveLength(0)
  await act(() => publishMainDrafts({ [threadDraft(agent, 'a')]: 'x' }))
  expect(marks()).toHaveLength(1)
  // The mark takes the leading status slot while idle, and stays single next to another status.
  expect(host.querySelector('[data-session-status]')).toBeNull()
  await render(false, 'completed')
  expect(marks()).toHaveLength(1)
  await render(true)
  expect(marks()).toHaveLength(0)
})

it('marks the parent chat for drafts in side chats, its terminal chat and terminal side chats', async () => {
  await act(() => root.render(<TooltipProvider>
    <ThreadRow thread={{ id: 'a', title: 'A', preview: '', cwd, updatedAt: 1, agent: 'claude' }} targetId={targetId} current={false} onActivate={() => {}} />
  </TooltipProvider>))
  const side = (draft: string) => useCodex.setState({ sideChats: { side: {
    targetId, agent: 'claude', parentThreadId: 'a', draft, annotations: [],
  } } as never })
  await act(() => side('  '))
  expect(marks()).toHaveLength(0)
  await act(() => side('ask'))
  expect(marks()).toHaveLength(1)
  await act(() => useCodex.setState({ sideChats: {} }))
  expect(marks()).toHaveLength(0)

  await act(() => useAgentTerminals.setState({ links: { [targetId]: { 'claude:a': { termId: 't1', cwd } } } }))
  // The same terminal showed another session before; that draft does not belong to this chat.
  await act(() => saveTerminalDraft(terminalDraftKey(targetId, 't1', 'previous', 1), { text: 'old', files: [] }))
  expect(marks()).toHaveLength(0)
  const own = terminalDraftKey(targetId, 't1', 'a', 1)
  await act(() => saveTerminalDraft(own, { text: 'typed', files: [] }))
  expect(marks()).toHaveLength(1)
  await act(() => saveTerminalDraft(own, { text: '', files: [] }))
  expect(marks()).toHaveLength(0)

  await act(() => useTerminalSideChats.setState({ chats: { x: { targetId, cwd, parent: 'a', info: { termId: 't2' } } } as never }))
  await act(() => saveTerminalDraft(terminalDraftKey(targetId, 't2', 's', 1), { text: 'side', files: [] }))
  expect(marks()).toHaveLength(1)
})

it('lists an unsent new chat on top of its project and reopens it with the same agent', async () => {
  const project: Project = { id: 'draft-project', targetId, name: 'Draft', path: cwd, lastOpenedAt: 0, trusted: true }
  const startDraft = vi.fn()
  useProjects.setState({
    byTarget: { [targetId]: { projects: [project], loading: false, error: null } },
    treeByTarget: new Map(), targetId, selectedId: project.id, load: vi.fn(async () => undefined),
  })
  useTargets.setState({ selectedId: targetId, states: { [targetId]: { id: targetId, state: 'ready' } } })
  useThreadPrefs.setState({ byTarget: { [targetId]: emptyThreadPrefs() } })
  useCodex.setState({
    currentTargetId: targetId, currentCwd: cwd, currentAgent: 'codex', currentThreadId: 'a', openingThread: null, startDraft,
    threadLists: { [JSON.stringify([targetId, cwd])]: { targetId, cwd, loading: false, error: null,
      threads: [{ id: 'a', title: 'A', preview: '', agent: 'codex', cwd, updatedAt: 1 }] } },
    refreshThreads: vi.fn(async () => undefined),
  })
  const row = () => [...host.querySelectorAll('button')].find((button) => button.textContent === '新对话')
  await act(() => root.render(<TooltipProvider><ProjectTree target={LOCAL_TARGET} onSelectTarget={vi.fn()} /></TooltipProvider>))
  expect(row()).toBeUndefined()

  const key = composerDraftKey({ currentTargetId: targetId, currentCwd: cwd, currentThreadId: null })
  await act(() => {
    rememberNewChatAgent(key, 'pi')
    publishMainDrafts({ [key]: 'x' })
  })
  expect(row()).toBeTruthy()
  expect(marks()).toHaveLength(1)
  await act(() => row()!.click())
  expect(startDraft).toHaveBeenCalledExactlyOnceWith('pi')
  // The composer itself is visible on the new chat page.
  await act(() => useCodex.setState({ currentThreadId: null }))
  expect(row()).toBeUndefined()
})

it('shows the opening of the draft in the hover preview and names side chats', async () => {
  await act(() => root.render(<TooltipProvider>
    <ThreadRow thread={{ id: 'a', title: 'A', preview: '', cwd, updatedAt: 1, agent: 'claude' }} targetId={targetId} current={false} onActivate={() => {}} />
  </TooltipProvider>))
  const preview = async () => {
    await act(() => host.querySelector('button')!.blur())
    await act(() => host.querySelector('button')!.focus())
    return document.querySelector('[role="tooltip"]')?.textContent
  }
  expect(await preview()).not.toContain('草稿')
  await act(() => {
    useCodex.setState({ sideChats: { side: { targetId, agent: 'claude', parentThreadId: 'a', draft: 'from the side', annotations: [] } } as never })
    useAgentTerminals.setState({ links: { [targetId]: { 'claude:a': { termId: 't1', cwd } } } })
  })
  expect(await preview()).toContain('侧边对话有未发送的草稿from the side')
  const scope = terminalDraftKey(targetId, 't1', 'a', 1)
  await act(() => saveTerminalDraft(scope, { text: 'from the terminal', files: [] }))
  expect(await preview()).toContain('有未发送的草稿from the terminal')
  await act(() => publishMainDrafts({ [threadDraft('claude', 'a')]: 'from the chat' }))
  // Edits that keep the draft unsent do not notify the list; the next preview still reads the latest text.
  await act(() => publishMainDrafts({ [threadDraft('claude', 'a')]: 'from the chat, edited' }))
  expect(await preview()).toContain('有未发送的草稿from the chat, edited')
  await act(() => saveTerminalDraft(scope, { text: '', files: [] }))
})

it('describes drafts without text by annotation, attachment or skill', () => {
  const annotations = [{ quote: 'quoted', comment: ' ' }]
  expect(draftExcerpt({ text: ' body ', annotations })).toBe('body')
  expect(draftExcerpt({ text: '\n', annotations })).toBe('quoted')
  expect(draftExcerpt({ text: '', attachments: [{ name: 'a.png' }], skills: [{ name: 'review' }] })).toBe('a.png, review')
})
