// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { TooltipProvider } from '../../components/primitives'
import { cardBodyProps, TaskHoverCard } from './TaskHoverCard'

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const prompt = '第一行任务名\n## 背景\n很长的任务说明正文'
const task: DelegatedTask = {
  id: 't1', agent: 'codex', cwd: '/home/code/app', status: 'running', turns: 2, createdAt: 1, updatedAt: 1,
  originTargetId: 'local', workerTargetId: 'ssh-93', prompt, activity: '正在跑测试',
}

const card = () => document.querySelector<HTMLElement>('[data-radix-popper-content-wrapper]')
const hover = (element: Element) => act(() => {
  element.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
  vi.advanceTimersByTime(500)
})

const render = (props: { disabled?: boolean; onOpen?: () => void } = {}) => act(() => root.render(
  <TooltipProvider><div>
    <TaskHoverCard task={task} workerName="hy-Ubuntu26" disabled={props.disabled}
      trigger={<div data-testid="body" {...cardBodyProps(props.onOpen, '打开执行方对话')}>卡片主体</div>} />
    <button type="button" data-testid="action">停止</button>
  </div></TooltipProvider>,
))

const body = () => host.querySelector('[data-testid="body"]')!

it('悬停卡片主体后弹出完整任务说明和明细，悬停底部按钮不弹出', async () => {
  await render()
  await hover(host.querySelector('[data-testid="action"]')!)
  expect(card()).toBeNull()

  await hover(body())
  const content = card()
  expect(content?.textContent).toContain('很长的任务说明正文')
  expect(content?.textContent).toContain('hy-Ubuntu26')
  expect(content?.textContent).toContain('/home/code/app')
  expect(content?.textContent).toContain('正在跑测试')
})

it('点击卡片主体打开对话并收起卡片，指针离开前不再弹出', async () => {
  const onOpen = vi.fn()
  await render({ onOpen })
  await hover(body())
  expect(card()).not.toBeNull()

  await act(() => {
    body().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    body().dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  expect(onOpen).toHaveBeenCalledOnce()
  await act(() => vi.advanceTimersByTime(500))
  expect(card()).toBeNull()

  await hover(body())
  expect(card()).toBeNull()
})

it('追问表单展开时不弹出卡片', async () => {
  await render({ disabled: true })
  await hover(body())
  expect(card()).toBeNull()
})

it('复制按钮复制完整任务说明', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  await render()
  await hover(body())
  const copy = card()!.querySelector<HTMLButtonElement>('button[aria-label="复制任务说明"]')!
  await act(async () => { copy.click() })
  expect(writeText).toHaveBeenCalledWith(prompt)
  expect(card()!.querySelector('button[aria-label="已复制任务说明"]')).not.toBeNull()
})
