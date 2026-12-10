// @vitest-environment jsdom
import { CodexRpc, type ApprovalView, type ThreadActionRpc, type ThreadView, type UserInput } from '@qn/codex-client'
import { act, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LONG_PRESS_MS } from '../sortable'
import { type AgentSession, useApp } from '../store'
import { MobileCodexTransport } from '../transport'
import { closeTopSheet } from '../workspace'
import { ApprovalCard } from './ApprovalCard'
import { CodexThreadActions } from './CodexThreadActions'
import { Composer } from './Composer'
import { DOCK_COLLAPSE_MS, StatusDock, type DockSheet } from './StatusDock'

it('手机版目标可读取和暂停，清除会先要求确认', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const dialog = HTMLDialogElement.prototype
  const showModal = Object.getOwnPropertyDescriptor(dialog, 'showModal')
  const close = Object.getOwnPropertyDescriptor(dialog, 'close')
  Object.defineProperty(dialog, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
  Object.defineProperty(dialog, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false } })
  const goal = { threadId: 't', objective: '跑完验收', status: 'active', tokenBudget: null, tokensUsed: 34 }
  const request = vi.fn().mockResolvedValueOnce({ goal }).mockResolvedValueOnce({ goal: { ...goal, status: 'paused' } })
    .mockResolvedValueOnce({ cleared: true })
  const rpc = { request, onNotification: () => () => undefined } as ThreadActionRpc
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const button = (label: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === label)
  try {
    await act(() => root.render(<CodexThreadActions action="goal" rpc={rpc} threadId="t" offline={false}
      untrusted={false} reviewBlocked={null} onClose={() => {}} />))
    expect(host.querySelector('textarea')?.value).toBe('跑完验收')
    await act(() => button('暂停目标')!.click())
    expect(request).toHaveBeenLastCalledWith('thread/goal/set', { threadId: 't', status: 'paused', origin: 'user' })
    await act(() => button('清除目标')!.click())
    expect(request).toHaveBeenCalledTimes(2)
    await act(() => button('确认清除')!.click())
    expect(request).toHaveBeenLastCalledWith('thread/goal/clear', { threadId: 't', origin: 'user' })
  } finally {
    await act(() => root.unmount())
    host.remove()
    if (showModal) Object.defineProperty(dialog, 'showModal', showModal)
    else Reflect.deleteProperty(dialog, 'showModal')
    if (close) Object.defineProperty(dialog, 'close', close)
    else Reflect.deleteProperty(dialog, 'close')
    vi.unstubAllGlobals()
  }
})

it('原生命令并入命令菜单，内置命令优先；计划模式在输入区常驻并可退出', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onSend = vi.fn<(text: string, attachments: UserInput[]) => Promise<boolean>>().mockResolvedValue(true)
  const opened = vi.fn()
  const exit = vi.fn()
  function Harness() {
    const [text, setText] = useState('')
    return <Composer draftKey="native-test" agent="claude" text={text} onChangeText={setText} onSend={onSend} onInterrupt={() => {}}
      running={false} sending={false} annotations={[]} onUpdateAnnotation={() => {}} onRemoveAnnotation={() => {}}
      quoteDraft={null} onConfirmQuote={() => {}} onCancelQuote={() => {}} canSteer={false}
      commands={{ run: () => {}, unavailable: () => null }} onCommandMenuOpen={opened}
      nativeCommands={[{ name: 'plugin:review', description: '审查改动', argumentHint: '[范围]' }]}
      planMode={{ disabled: false, onExit: exit }} />
  }
  const textarea = () => host.querySelector('textarea')!
  const type = async (value: string) => {
    const input = textarea()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value)
    input.setSelectionRange(value.length, value.length)
    await act(() => { input.dispatchEvent(new Event('input', { bubbles: true })) })
  }
  const options = () => [...host.querySelectorAll<HTMLButtonElement>('[aria-label="对话命令"] button')]
  try {
    await act(() => root.render(<Harness />))
    expect(host.querySelector('.qn-plan-mode')?.textContent).toContain('计划模式')
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="退出计划模式"]')!.click())
    expect(exit).toHaveBeenCalledOnce()

    await type('/plugin:re')
    expect(opened).toHaveBeenCalledOnce()
    expect(options().map((button) => button.textContent)).toEqual([expect.stringContaining('/plugin:review[范围]审查改动')])
    expect(options()[0]?.querySelector('.qn-mono.font-normal')?.textContent).toBe('/plugin:review')
    await act(() => options()[0]!.click())
    expect(textarea().value).toBe('/plugin:review ')
    await type('/plugin:review 本次改动')
    await act(() => host.querySelector<HTMLButtonElement>('.qn-send-button')!.click())
    // 原生命令随正文发送，不拆成技能输入。
    expect(onSend).toHaveBeenCalledWith('/plugin:review 本次改动', [], 'queue')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('计划审批显示完整计划，只提供批准与继续规划', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const decide = vi.fn()
  const approval: ApprovalView = {
    requestId: 1, threadId: 't', kind: 'command', title: '命令执行审批', detail: 'ExitPlanMode {}',
    method: 'item/commandExecution/requestApproval', raw: { params: {} },
  }
  const plan = `# 方案\n\n${Array.from({ length: 60 }, (_, index) => `${index + 1}. 步骤 ${index + 1}`).join('\n')}`
  try {
    await act(() => root.render(<ApprovalCard approval={approval} agent="claude" plan={plan} submitting={false} offline={false} onDecide={decide} />))
    expect(host.querySelector('h1')?.textContent).toBe('方案')
    expect(host.querySelectorAll('li')).toHaveLength(60)
    expect([...host.querySelectorAll('button')].map((button) => button.textContent)).toEqual(['批准计划', '继续规划'])
    expect(decide).not.toHaveBeenCalled()
    await act(() => host.querySelectorAll('button')[1]!.click())
    expect(decide).toHaveBeenCalledExactlyOnceWith('decline')
    // 取不到计划正文时退回审批摘要。
    await act(() => root.render(<ApprovalCard approval={approval} agent="claude" plan="" submitting={false} offline={false} onDecide={decide} />))
    expect(host.querySelector('pre')?.textContent).toBe('ExitPlanMode {}')
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('状态胶囊提供后台任务详情，确认后才停止，任务结束时保留已打开的详情', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const methods = {
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  }
  for (const [name, value] of Object.entries(methods)) {
    Object.defineProperty(HTMLDialogElement.prototype, name, { value, configurable: true })
  }
  function Dock({ done = false }: { done?: boolean }) {
    const [sheet, setSheet] = useState<DockSheet | null>(null)
    const scroll = useRef<HTMLDivElement>(null)
    return <StatusDock sheet={sheet} onSheetChange={setSheet} scrollRef={scroll} running subagents={[]} rpc={null}
      renderItem={() => null} plan={{ turnId: 'u', explanation: null, steps: [
        { step: '读代码', status: 'completed' }, { step: '改代码', status: done ? 'completed' : 'inProgress' },
      ] }} />
  }
  const initial = useApp.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const transport = new MobileCodexTransport('local', async () => undefined, 'claude')
  const rpc = new CodexRpc(transport)
  const thread: ThreadView = {
    id: 'bg', status: 'idle', activeTurnId: null, items: [], pendingApprovals: [],
    backgroundTasks: [{ id: 'build', runId: 'r1', type: 'local_bash', description: '构建', progress: { summary: '正在编译' } }],
  }
  const session: AgentSession = {
    key: 'claude:local', agent: 'claude', targetId: 'local', rpc, transport,
    opened: true, opening: false, openError: null, lastSeq: null,
    resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(), state: { threads: { bg: thread } },
  }
  const refresh = vi.fn().mockResolvedValue(undefined)
  const stop = vi.fn().mockResolvedValue(false)
  try {
    await act(() => {
      useApp.setState({ selectedTargetId: 'local', selectedAgent: 'claude', selectedThreadId: 'bg', eventsConnected: true,
        sessions: { [session.key]: session }, refreshBackgroundTasks: refresh, stopBackgroundTask: stop })
      vi.useFakeTimers()
      root.render(<Dock />)
    })
    const dock = () => host.querySelector('.qn-status-dock')
    const open = async (label: string) => {
      await act(() => host.querySelector<HTMLButtonElement>(`.qn-status-dock [aria-label="${label}"]`)!.click())
    }
    expect(dock()?.getAttribute('data-state')).toBe('open')
    expect(refresh).toHaveBeenCalledOnce()
    await open('任务清单 1/2')
    expect(host.querySelector('dialog[open]')?.textContent).toContain('改代码')
    await act(() => { closeTopSheet() })
    expect(host.querySelector('dialog[open]')).toBeNull()
    // 无操作几秒后收成单个图标，点一下重新展开。
    await act(() => vi.advanceTimersByTime(DOCK_COLLAPSE_MS))
    expect(dock()?.querySelectorAll('button')).toHaveLength(1)
    await open('对话状态')
    expect(dock()?.querySelectorAll('button')).toHaveLength(2)
    await open('后台任务（1）')
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="查看任务 构建"]')!.click())
    const detail = () => host.querySelector('dialog[open]')
    const button = (label: string) => [...detail()!.querySelectorAll('button')].find((item) => item.textContent === label)!
    expect(detail()?.textContent).toContain('正在编译')
    await act(() => button('停止任务').click())
    expect(stop).not.toHaveBeenCalled()
    await act(() => button('确认停止').click())
    expect(stop).toHaveBeenCalledExactlyOnceWith('build')
    expect(button('停止任务').disabled).toBe(false)
    // 即使是最后一个任务，详情也保留，后到的结果可继续展示。
    await act(() => useApp.setState({ sessions: { [session.key]: { ...session,
      state: { threads: { bg: { ...thread, backgroundTasks: [], items: [{
        kind: 'backgroundTask', id: 'notification', taskId: 'build', runId: 'r1', summary: '编译结束', result: '原始构建结果', status: 'completed',
      }] } } } } } }))
    expect(detail()?.textContent).toContain('已完成')
    expect(detail()?.textContent).toContain('查看原始输出')
    expect(detail()?.textContent).toContain('原始构建结果')
    await act(() => { closeTopSheet() })
    expect(detail()).toBeNull()
    await act(() => root.render(<Dock done />))
    expect(dock()?.getAttribute('data-state')).toBe('closed')
    // 没有后台任务能力的 Agent 不显示入口。
    await act(() => useApp.setState({ selectedAgent: 'codex', sessions: { 'codex:local': { ...session, key: 'codex:local', agent: 'codex' } } }))
    expect(host.querySelector('[aria-label="后台任务（1）"]')?.closest('[data-state="open"]') ?? null).toBeNull()
  } finally {
    vi.useRealTimers()
    await act(() => root.unmount())
    useApp.setState(initial)
    rpc.dispose()
    vi.unstubAllGlobals()
  }
})

it('状态胶囊长按后可拖动，保持在对话区内，靠近右缘松手贴边', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  let resize: (() => void) | undefined
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback }
    observe() {}
    disconnect() {}
  })
  const open = vi.fn()
  const scrollRef = { current: null }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<StatusDock sheet={null} onSheetChange={open} scrollRef={scrollRef}
      running subagents={[]} rpc={null} renderItem={() => null}
      plan={{ turnId: 'drag', explanation: null, steps: [{ step: '检查位置', status: 'inProgress' }] }} />))
    const dock = host.querySelector<HTMLDivElement>('.qn-status-dock')!
    const button = dock.querySelector('button')!
    let height = 480
    Object.defineProperties(host, { clientWidth: { value: 360 }, clientHeight: { get: () => height } })
    Object.defineProperties(dock, {
      offsetWidth: { value: 44 }, offsetHeight: { value: 44 },
      offsetTop: { get: () => Number.parseFloat(dock.style.top || '64') },
      offsetLeft: { get: () => 316 - Number.parseFloat(dock.style.right || '16') },
    })
    dock.style.setProperty('--qn-status-dock-top', '64px')
    await act(() => resize?.())
    const pointer = (type: string, clientX: number, clientY: number) => act(() => {
      button.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true, clientX, clientY }))
    })
    const hold = () => act(() => vi.advanceTimersByTime(LONG_PRESS_MS))
    const click = () => act(() => { button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })

    await pointer('pointerdown', 320, 85)
    await pointer('pointerup', 320, 85)
    await click()
    expect(open).toHaveBeenCalledExactlyOnceWith('plan')
    open.mockClear()
    await pointer('pointerdown', 320, 85)
    await pointer('pointermove', 300, 85)
    await hold()
    expect(dock.hasAttribute('data-dragging')).toBe(false)
    expect(dock.style.top).toBe('')
    await pointer('pointerup', 300, 85)
    await click()
    expect(open).not.toHaveBeenCalled()

    await pointer('pointerdown', 320, 85)
    await hold()
    expect(dock.hasAttribute('data-dragging')).toBe(true)
    await pointer('pointermove', 220, 0)
    expect(dock.style.top).toBe('64px')
    expect(dock.style.right).toBe('116px')
    await pointer('pointermove', 320, 520)
    expect(dock.style.top).toBe('380px')
    expect(dock.style.right).toBe('16px')
    await pointer('pointerup', 320, 520)
    expect(dock.hasAttribute('data-dragging')).toBe(false)
    expect(Number.parseFloat(dock.style.right)).toBe(0)
    await click()
    expect(open).not.toHaveBeenCalled()

    height = 280
    await act(() => resize?.())
    expect(dock.style.top).toBe('180px')
    height = 480
    await act(() => resize?.())
    expect(dock.style.top).toBe('380px')
    await pointer('pointerdown', 340, 400)
    await hold()
    await pointer('pointermove', 200, 200)
    await pointer('pointercancel', 200, 200)
    expect(dock.style.top).toBe('380px')
    expect(Number.parseFloat(dock.style.right)).toBe(0)
    await pointer('pointerdown', 340, 400)
    await pointer('pointerup', 340, 400)
    await click()
    expect(open).toHaveBeenCalledExactlyOnceWith('plan')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('待回答入口排在状态胶囊最下方，点一下回到卡片，处理前不自动收起', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const reveal = vi.fn()
  const scrollRef = { current: null }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = (count: number, kind: 'answer' | 'approval' = 'answer') => root.render(
    <StatusDock sheet={null} onSheetChange={() => undefined} scrollRef={scrollRef} running subagents={[]} rpc={null}
      renderItem={() => null} plan={{ turnId: 'q', explanation: null, steps: [{ step: '等回答', status: 'inProgress' }] }}
      attention={count ? { kind, count, onClick: reveal } : null} />)
  try {
    await act(() => render(2))
    const labels = () => [...host.querySelectorAll('.qn-status-dock button')].map((item) => item.getAttribute('aria-label'))
    expect(labels()).toEqual(['任务清单 0/1', '2 项待回答'])
    await act(() => vi.advanceTimersByTime(DOCK_COLLAPSE_MS * 2))
    expect(labels()).toEqual(['任务清单 0/1', '2 项待回答'])
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="2 项待回答"]')!.click())
    expect(reveal).toHaveBeenCalledOnce()
    await act(() => render(1, 'approval'))
    expect(labels()).toEqual(['任务清单 0/1', '1 项待审批'])
    // 卡片回到屏幕内后入口撤下，恢复原来的自动收起。
    await act(() => render(0))
    await act(() => vi.advanceTimersByTime(DOCK_COLLAPSE_MS))
    expect(labels()).toEqual(['任务清单 0/1'])
  } finally {
    vi.useRealTimers()
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
