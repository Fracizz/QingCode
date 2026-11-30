// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { sessionKey } from '../../lib/agents'
import * as backend from '../../lib/backend'
import { backendTransportIo } from '../../lib/codexTransport'
import { threadKey, toThreadSummaries, type ThreadSummary } from '../../lib/threads'
import { useCodex } from '../../store/codex'
import { useThreadPrefs } from '../../store/threadPrefs'
import { TooltipProvider } from '../primitives'
import { ThreadRow } from './ThreadRow'

it.each([
  { agent: 'codex', label: 'Codex' },
  { agent: 'claude', label: 'Claude' },
  { agent: 'pi', label: 'pi' },
] as const)('对话行显示 $label 的图标，提示卡显示精确到秒的创建与更新时间', async ({ agent, label }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const createdAt = new Date(2026, 10, 30, 11, 23, 14).getTime()
  const updatedAt = createdAt + 27_000
  const [thread] = toThreadSummaries([{ id: 'thread', name: '拉取代码', cwd: '/project', createdAt: createdAt / 1000, updatedAt }], agent)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = (summary: ThreadSummary) => root.render(
    <TooltipProvider><ThreadRow thread={summary} targetId="local" current={false} onActivate={() => {}} /></TooltipProvider>,
  )

  try {
    await act(() => render(thread!))
    expect(host.querySelector(`[data-qn-tip="${label}"] > svg`)).toBeTruthy()
    await act(() => host.querySelector('button')!.focus())
    const preview = () => document.querySelector('[role="tooltip"]')?.textContent
    expect(preview()).toMatch(/创建于 2026.*11:23:14/)
    expect(preview()).toMatch(/更新于 2026.*11:23:41/)
    await act(() => render({ ...thread!, createdAt: undefined }))
    expect(preview()).not.toContain('创建于')
    expect(preview()).toMatch(/更新于 2026.*11:23:41/)
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('打开有新结果的会话后移除未读图标，同时保留当前会话选中态', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const thread: ThreadSummary = {
    id: 'thread', title: '拉取代码', preview: '', cwd: '/project', updatedAt: Date.now(),
    agent: 'codex', activity: 'completed',
  }
  const targetId = 'local'
  const key = threadKey(thread.agent, thread.id)
  const { openThread } = useCodex.getState()
  const prefs = useThreadPrefs.getState()
  prefs.setUnread(targetId, key, true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = (current: boolean) => root.render(
    <TooltipProvider>
      <ThreadRow thread={thread} targetId={targetId} current={current} onActivate={() => {}} />
    </TooltipProvider>,
  )
  const open = vi.fn(async () => {
    useThreadPrefs.getState().setUnread(targetId, key, false)
    render(true)
  })
  useCodex.setState({ openThread: open })

  try {
    await act(() => render(false))
    expect(host.querySelector('[aria-label="有新结果"] svg.lucide-circle-check')).toBeTruthy()
    expect(host.querySelector('button')?.textContent).toBe(thread.title)

    await act(() => host.querySelector('button')!.click())
    expect(open).toHaveBeenCalledExactlyOnceWith(thread.id, thread.agent)
    expect(host.querySelector('button[aria-current="true"]')).toBeTruthy()
    expect(host.querySelector('[role="img"]')).toBeNull()

    await act(() => render(false))
    expect(host.querySelector('[role="img"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState({ openThread })
    useThreadPrefs.setState(prefs)
    vi.unstubAllGlobals()
  }
})

it('运行中的 Codex 对话可用右键快捷键分支，归档须先确认', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const thread: ThreadSummary = {
    id: 'live-thread', title: '正在运行的对话', preview: '', cwd: '/project', updatedAt: 0,
    agent: 'codex', activity: 'running',
  }
  const before = useCodex.getState()
  const forkThread = vi.fn(async () => true)
  const archiveThread = vi.fn(async () => true)
  useCodex.setState({ forkThread, archiveThread })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(<TooltipProvider>
      <ThreadRow thread={thread} targetId="local" current={false} onActivate={() => {}} />
    </TooltipProvider>))
    const title = host.querySelector('button')!
    const openMenu = () => act(() => title.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    const press = (key: string) => act(() => document.querySelector('[role="menu"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })))

    await openMenu()
    await press('x')
    expect(forkThread).toHaveBeenCalledExactlyOnceWith(thread.id, thread.agent)

    await openMenu()
    await press('a')
    expect(archiveThread).not.toHaveBeenCalled()
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('归档会结束 Codex 正在执行的工作')
    const confirm = [...dialog.querySelectorAll('button')].find((button) => button.textContent === '归档')!
    await act(() => confirm.click())
    expect(archiveThread).toHaveBeenCalledExactlyOnceWith(thread.id, thread.agent, { targetId: 'local', allowRunning: true })
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState({ forkThread: before.forkThread, archiveThread: before.archiveThread })
    vi.unstubAllGlobals()
  }
})

it('桌面收到 Claude 的回答确认后，侧栏将待回答切回运行中', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const thread: ThreadSummary = {
    id: 'claude-question', title: '确认目标分支', preview: '', cwd: '/project', updatedAt: Date.now(),
    agent: 'claude', activity: 'input',
  }
  const targetId = 'claude-host'
  const key = sessionKey(targetId, thread.agent)
  const before = useCodex.getState()
  let receive: Parameters<typeof backendTransportIo.onRecv>[0] = () => undefined
  const emit = (msg: unknown) => receive({ targetId, agent: thread.agent, seq: null, msg })
  vi.spyOn(backend, 'call').mockResolvedValue({ initialize: null, lastSeq: 0, truncated: false })
  vi.spyOn(backendTransportIo, 'onRecv').mockImplementation((listener) => {
    receive = listener
    return () => { receive = () => undefined }
  })
  vi.spyOn(backendTransportIo, 'send').mockImplementation(async (_targetId, _agent, msg) => {
    const { id } = msg as { id: number }
    emit({ id, result: { data: [] } })
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    expect(await before.ensureOpen(targetId, thread.agent)).toBe(true)
    emit({ method: 'thread/status/changed', params: {
      threadId: thread.id, status: { type: 'active', activeFlags: ['waitingOnUserInput'] },
    } })
    emit({ id: 'question', method: 'item/tool/requestUserInput', params: {
      threadId: thread.id, turnId: 'turn1', itemId: 'question-item',
      questions: [{ id: 'branch', header: '分支', question: '目标分支？', options: [] }],
    } })
    await act(() => root.render(
      <TooltipProvider>
        <ThreadRow thread={thread} targetId={targetId} current={false} onActivate={() => {}} />
      </TooltipProvider>,
    ))
    expect(host.querySelector('[aria-label="待回答"]')).toBeTruthy()

    await act(() => emit({ method: 'serverRequest/resolved', params: { requestId: 'question' } }))
    expect(host.querySelector('[aria-label="待回答"]')).toBeNull()
    expect(host.querySelector('[aria-label="运行中"]')).toBeTruthy()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.getState().sessions[key]?.transport.dispose()
    useCodex.setState(before)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
