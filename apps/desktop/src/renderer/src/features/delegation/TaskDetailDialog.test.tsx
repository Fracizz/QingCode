// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { TooltipProvider } from '../../components/primitives'
import { DelegationDialogs } from './DelegationDialogs'
import { useDelegation } from './delegationStore'
import { WorkerTray } from './WorkerTray'

const prompt = '第一行任务名\n## 背景\n很长的任务说明正文'
const task: DelegatedTask = {
  id: 't1', agent: 'codex', cwd: '/home/code/app', status: 'running', turns: 2, createdAt: 1, updatedAt: 1,
  originTargetId: 'local', originTerminalId: 'term-a', workerTargetId: 'ssh-93', prompt, activity: '正在跑测试',
}

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
const initial = useDelegation.getState()

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  useDelegation.setState({ tasks: { [task.id]: task } })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  useDelegation.setState(initial, true)
  host.remove()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const detail = () => document.querySelector<HTMLElement>('[role="dialog"]')
const render = () => act(() => root.render(
  <TooltipProvider><WorkerTray targetId="local" terminalId="term-a" /><DelegationDialogs /></TooltipProvider>,
))

async function openDetail() {
  const button = host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!
  await act(() => { button.focus(); button.click() })
  return button
}

it('鼠标经过不遮住终端；打开详情后先看动态，关闭时焦点回到任务标题', async () => {
  await render()
  await act(() => {
    host.querySelector('button[aria-haspopup="dialog"]')!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
    vi.advanceTimersByTime(500)
  })
  expect(detail()).toBeNull()
  const button = await openDetail()
  expect(detail()?.textContent).toContain('正在跑测试')
  expect(detail()?.textContent).toContain('/home/code/app')
  expect(detail()?.textContent).not.toContain('很长的任务说明正文')
  await act(() => detail()!.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click())
  await act(() => vi.advanceTimersByTime(500))
  await act(() => vi.advanceTimersByTime(10))
  expect(detail()).toBeNull()
  expect(document.activeElement).toBe(button)
})

it('主聊的执行方悬浮在右下角，展开后可按 Esc 收起并返回焦点', async () => {
  useDelegation.setState({ tasks: { [task.id]: { ...task, status: 'completed', originTerminalId: undefined, originThreadId: 'thread-a' } } })
  await act(() => root.render(<TooltipProvider><WorkerTray targetId="local" threadId="thread-a" /></TooltipProvider>))
  const tray = host.querySelector<HTMLElement>('[aria-label="执行方"]')!
  const toggle = tray.querySelector<HTMLButtonElement>('button[aria-expanded]')!
  expect(tray.classList).toContain('absolute')
  expect(tray.classList).toContain('bottom-2')
  expect(tray.textContent).toContain('1 个已完成')
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  await act(() => toggle.click())
  const title = tray.querySelector<HTMLButtonElement>('li button')!
  expect(title.textContent).toBe('第一行任务名')
  expect(tray.querySelector('[aria-label="打开派发看板"]')).not.toBeNull()
  await act(() => {
    title.focus()
    title.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(toggle)
})

it('详情反映当前待审批内容，并能复制完整任务说明和基线', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  await render()
  await openDetail()
  const base = '0123456789abcdef'
  const summary = `请审批目录中的命令 ${'x'.repeat(350)} final-marker`
  await act(() => useDelegation.setState({ tasks: { [task.id]: {
    ...task, status: 'waiting', pendingApproval: { kind: 'command', requestId: 1, summary },
    dispatchRoute: 'direct',
    worktree: { path: '/wt', branch: 'qn/t1', base },
  } } }))
  expect(detail()?.textContent).toContain(summary)
  expect(detail()?.textContent).toContain('派发时连接')
  expect(detail()?.textContent).toContain('TLS 直连')
  await act(async () => detail()!.querySelector<HTMLButtonElement>('button[aria-label="复制基线"]')!.click())
  expect(writeText).toHaveBeenLastCalledWith(base)
  const briefTab = [...detail()!.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((tab) => tab.textContent === '任务说明')!
  await act(() => briefTab.focus())
  expect(detail()?.textContent).toContain('很长的任务说明正文')
  await act(async () => detail()!.querySelector<HTMLButtonElement>('button[aria-label="复制任务说明"]')!.click())
  expect(writeText).toHaveBeenLastCalledWith(prompt)
})

it('任务结束时分别显示验证失败和缺少预期补丁', async () => {
  await render()
  await openDetail()
  await act(() => useDelegation.setState({ tasks: { [task.id]: { ...task, status: 'completed', expectPatch: true,
    completion: { verification: 'failed', patch: { status: 'missing' } }, changes: 0,
  } } }))
  expect(detail()?.textContent).toContain('已完成')
  expect(detail()?.textContent).toContain('验证失败')
  expect(detail()?.textContent).toContain('缺少预期补丁')
})
