// @vitest-environment jsdom
import type { TerminalChatController, TerminalChatState } from '@qn/codex-client'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TerminalQueue, useTerminalQueueEdit, type TerminalQueueNewChat } from './TerminalQueue'

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const working = (patch: Partial<TerminalChatState>) => ({
  working: true, writable: true, canSteer: true, canInsert: true, queueItemDelivery: true, queueVersion: 'v1',
  queueItems: [{ text: '看这张图', images: ['/tmp/shot.png'] }], ...patch,
}) as TerminalChatState

function Harness({ state, controller, sideContinue, newChat }: {
  state: TerminalChatState
  controller: TerminalChatController
  sideContinue?: TerminalQueueNewChat['start']
  newChat?: TerminalQueueNewChat
}) {
  const ref = { current: controller }
  const editor = useTerminalQueueEdit(state, ref, false)
  return <TerminalQueue state={state} controller={ref} draft="" hasAttachments={false} setDraft={() => {}}
    sideContinue={sideContinue} newChat={newChat} disabled={false} editor={editor} />
}

const button = (label: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === label)!

it('旧服务不支持带图引导时点按说明原因，不发送', async () => {
  const sendQueuedItem = vi.fn()
  await act(() => root.render(<Harness state={working({})} controller={{ sendQueuedItem } as unknown as TerminalChatController} />))
  const steer = button('引导')
  expect(steer.getAttribute('aria-disabled')).toBe('true')
  await act(() => steer.click())
  expect(sendQueuedItem).not.toHaveBeenCalled()
  expect(host.querySelector('[role="status"]')?.textContent).toContain('不支持带图引导')
})

it('支持带图引导时发送并在按钮上显示进度，完成后恢复', async () => {
  let finish!: (value: boolean) => void
  const sendQueuedItem = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve }))
  await act(() => root.render(<Harness state={working({ steerImages: true })} controller={{ sendQueuedItem } as unknown as TerminalChatController} />))
  const steer = button('引导')
  expect(steer.getAttribute('aria-disabled')).toBe('false')
  await act(() => steer.click())
  expect(sendQueuedItem).toHaveBeenCalledExactlyOnceWith(0, 'v1', 'steer')
  expect(button('正在引导…').getAttribute('aria-busy')).toBe('true')
  await act(() => button('正在引导…').click())
  expect(sendQueuedItem).toHaveBeenCalledTimes(1)
  await act(async () => finish(true))
  expect(button('引导')).toBeDefined()
})

it.each([
  [undefined, true, ''],
  [{ modelInvocable: true }, true, ''],
  [{ modelInvocable: false }, false, '只能由用户直接调用'],
  [{}, false, '不支持技能引导'],
] as const)('技能 %j 能否引导：%s', async (skill, allowed, reason) => {
  const sendQueuedItem = vi.fn().mockResolvedValue(true)
  await act(() => root.render(<Harness state={working({ queueItems: [{ text: '/agent-cli-x 10.25', images: [] }],
    skills: skill && [{ name: 'agent-cli-x', scope: 'user', description: '', ...skill }] })}
    controller={{ sendQueuedItem } as unknown as TerminalChatController} />))
  await act(() => button('引导').click())
  expect(sendQueuedItem).toHaveBeenCalledTimes(allowed ? 1 : 0)
  if (!allowed) expect(host.querySelector('[role="status"]')?.textContent).toContain(reason)
})

const menuItems = async () => {
  await act(() => host.querySelector('[aria-label="更多操作"]')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
}

it.each([
  { text: '接着在侧边聊', images: [] },
  { text: '[shot.png] 看这张图', images: ['/tmp/shot.png'] },
])('「侧边栏继续」把排队消息（$text）连同图片交给侧边对话，并从队列移除', async (item) => {
  const replaceQueue = vi.fn(async () => true)
  const sideContinue = vi.fn()
  const state = working({ working: false, queueItems: [item] })
  await act(() => root.render(
    <Harness state={state} controller={{ replaceQueue } as unknown as TerminalChatController} sideContinue={sideContinue} />))
  const side = (await menuItems()).find((item) => item.textContent?.trim() === '侧边栏继续')!
  expect(side).toBeDefined()
  await act(() => side.click())
  expect(replaceQueue).toHaveBeenCalledExactlyOnceWith([], 'v1')
  expect(sideContinue).toHaveBeenCalledExactlyOnceWith(item)
})

it('没有侧聊能力或排队的是 /compact 时不提供「侧边栏继续」', async () => {
  const controller = { replaceQueue: vi.fn(async () => true) } as unknown as TerminalChatController
  const text = working({ working: false, queueItems: [{ text: '纯文本', images: [] }] })
  await act(() => root.render(<Harness state={text} controller={controller} />))
  expect((await menuItems()).some((item) => item.textContent?.trim() === '侧边栏继续')).toBe(false)
  await act(() => root.render(
    <Harness state={working({ working: false, queueItems: [{ text: '/compact', images: [] }] })} controller={controller} sideContinue={() => {}} />))
  expect((await menuItems()).some((item) => item.textContent?.trim() === '侧边栏继续')).toBe(false)
})

it('「新对话开始 / 新对话继续」出队后把正文和图片交给新对话；不能分支时禁用「新对话继续」', async () => {
  const replaceQueue = vi.fn(async () => true)
  const start = vi.fn()
  const item = { text: '看这张图', images: ['/tmp/shot.png'] }
  await act(() => root.render(<Harness state={working({ working: false, queueItems: [item] })}
    controller={{ replaceQueue } as unknown as TerminalChatController} newChat={{ start }} />))
  const items = await menuItems()
  const fork = items.find((entry) => entry.textContent?.trim() === '新对话继续')!
  expect(fork.getAttribute('aria-disabled')).toBe('true')
  await act(() => items.find((entry) => entry.textContent?.trim() === '新对话开始')!.click())
  expect(replaceQueue).toHaveBeenCalledExactlyOnceWith([], 'v1')
  expect(start).toHaveBeenCalledExactlyOnceWith(item)
})

it('拖动后按当前版本提交新顺序；待核对时不可拖动', async () => {
  const replaceQueue = vi.fn(async () => true)
  const controller = { replaceQueue } as unknown as TerminalChatController
  const [a, b] = ['甲', '乙'].map((text) => ({ text, images: [] }))
  await act(() => root.render(<Harness state={working({ queueItems: [a!, b!] })} controller={controller} />))
  const grips = () => [...host.querySelectorAll<HTMLElement>('[data-queue-grip]')]
  const altDown = () => act(async () => {
    grips()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))
  })
  await altDown()
  expect(replaceQueue).toHaveBeenCalledExactlyOnceWith([b, a], 'v1')
  await act(() => root.render(<Harness state={working({ queueItems: [a!, b!], queueUnverified: true })} controller={controller} />))
  expect(grips()[0]!.getAttribute('aria-disabled')).toBe('true')
  await altDown()
  expect(replaceQueue).toHaveBeenCalledTimes(1)
})
