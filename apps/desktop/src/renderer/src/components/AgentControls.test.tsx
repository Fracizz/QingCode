// @vitest-environment jsdom
import { act, type PropsWithChildren, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApprovalView, FileRewindResult } from '@qn/codex-client'
import { ApprovalCard } from './ApprovalCard'
import type { ThreadActionRpc } from '@qn/codex-client'
import { PlanPanel } from './PlanPanel'
import { RewindDialog } from './RewindDialog'
import { UserInputCard } from './UserInputCard'

const checkpointRpc = vi.hoisted(() => vi.fn())
vi.mock('../features/workspace/serverCall', () => ({ serverCall: checkpointRpc, onServerEvt: vi.fn() }))
const rewind = vi.hoisted(() => vi.fn<(chat: unknown, turnId: string, dryRun: boolean) => Promise<FileRewindResult>>())

vi.mock('../store/codex', () => ({
  useCodex: (select: (state: { rewindFiles: typeof rewind }) => unknown) => select({ rewindFiles: rewind }),
}))
vi.mock('./MessageItem', () => ({ ReplyMarkdown: ({ text }: { text: string }) => <div data-markdown>{text}</div> }))
vi.mock('./ui', () => ({
  Badge: ({ children }: PropsWithChildren) => <span>{children}</span>,
  ErrorNote: ({ message }: { message: string }) => <p role="alert">{message}</p>,
  Modal: ({ title, description, children, footer }: PropsWithChildren<{ title: string; description?: ReactNode; footer?: ReactNode }>) =>
    <div role="dialog"><h2>{title}</h2><p>{description}</p>{children}{footer}</div>,
}))

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  rewind.mockReset()
  checkpointRpc.mockReset()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const button = (label: string) => Array.from(host.querySelectorAll('button')).find((item) => item.textContent === label)

it.each([
  ['行内编号', '范围： ① 接入； ② 上报。'],
  ['原有换行', '范围：\n  ① 接入； ② 上报。\n\n确认吗？'],
])('提问卡片按原文显示%s', async (_name, question) => {
  const approval: ApprovalView = {
    requestId: 'a', threadId: 't', kind: 'other', title: '提问', detail: question,
    method: 'item/tool/requestUserInput', raw: {},
    questions: [{ id: 'q', header: '', question, isOther: true, isSecret: false, multiSelect: false, options: [] }],
  }
  await act(() => root.render(<UserInputCard approval={approval} onSubmit={vi.fn()} />))
  const legend = host.querySelector('legend')
  expect(legend?.textContent).toBe(question)
  expect(legend?.classList.contains('whitespace-pre-wrap')).toBe(true)
})

it('提问卡片的提交按钮在右侧，跳过在它左边', async () => {
  const approval: ApprovalView = {
    requestId: 'a', threadId: 't', kind: 'other', title: '提问', detail: '',
    method: 'item/tool/requestUserInput', raw: {},
  }
  await act(() => root.render(<UserInputCard approval={approval} onSubmit={vi.fn()} />))
  const footer = button('提交回答')?.parentElement
  expect(footer?.classList.contains('justify-end')).toBe(true)
  expect(Array.from(footer!.querySelectorAll('button'), (item) => item.textContent)).toEqual(['跳过', '提交回答'])
})

it('提问选项的 Markdown 预览可查看，提交只回传选项文本', async () => {
  const onSubmit = vi.fn()
  const preview = '**字段**\n\n![图片](https://example.com/image.png)'
  await act(() => root.render(<UserInputCard approval={{ title: '提问', questions: [{
    id: 'q', header: '', question: '使用哪套布局？', isOther: false, isSecret: false, multiSelect: false,
    options: [{ label: '方案 A', description: '', preview }],
  }] }} onSubmit={onSubmit} />))
  const details = host.querySelector('details')!
  expect(details.open).toBe(false)
  expect(details.querySelector('strong')?.textContent).toBe('字段')
  expect(details.querySelector('img')).toBeNull()
  const option = host.querySelector<HTMLButtonElement>('[role="radio"]')!
  await act(() => details.querySelector('summary')!.click())
  expect(option.getAttribute('aria-checked')).toBe('false')
  await act(() => option.click())
  await act(() => button('提交回答')!.click())
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ q: ['方案 A'] })
})

describe('计划审批卡', () => {
  const approval = {
    requestId: 'a', threadId: 't', kind: 'command', title: '命令执行审批', detail: '$ ExitPlanMode {"plan":"截断…',
    method: 'item/commandExecution/requestApproval', raw: {},
  } as ApprovalView

  it('展示完整计划，只提供批准与继续规划，不自动应答', async () => {
    const onDecide = vi.fn()
    const plan = '步骤。'.repeat(400)
    await act(() => root.render(<ApprovalCard approval={approval} plan={plan} onDecide={onDecide} />))
    expect(host.querySelector('[data-markdown]')?.textContent).toBe(plan)
    expect(button('本对话允许')).toBeUndefined()
    expect(onDecide).not.toHaveBeenCalled()
    await act(() => button('继续规划')!.click())
    await act(() => button('批准计划')!.click())
    expect(onDecide.mock.calls).toEqual([['decline'], ['accept']])
  })

  it('取不到计划时显示原始参数摘要', async () => {
    await act(() => root.render(<ApprovalCard approval={approval} plan="" onDecide={vi.fn()} />))
    expect(host.textContent).toContain(approval.detail)
  })
})

describe('回滚文件确认框', () => {
  const chat = { targetId: 'local', agent: 'claude', threadId: 't' } as const
  const result = (patch: Partial<FileRewindResult> = {}): FileRewindResult =>
    ({ canRewind: true, filesChanged: ['src/a.ts'], insertions: 3, deletions: 1, ...patch })
  const render = () => act(async () => { root.render(<RewindDialog chat={chat} turnId="turn-1" onClose={vi.fn()} />) })

  it('SDK 不可用时重新预览工作区的全部影响，撤销也需要再次确认', async () => {
    rewind.mockResolvedValue(result({ canRewind: false }))
    const preview = { ...result(), shared: true, confirmation: 'preview' }
    checkpointRpc.mockResolvedValueOnce(preview).mockResolvedValueOnce({ ...result(), undoId: 'undo' })
      .mockResolvedValueOnce({ ...preview, confirmation: 'again' }).mockResolvedValueOnce(result())
    await act(async () => {
      root.render(<RewindDialog chat={chat} turnId="turn" checkpoint={{ cwd: '/repo', id: 'user' }} onClose={vi.fn()} />)
    })
    expect(checkpointRpc).not.toHaveBeenCalled()
    await act(async () => { button('查看工作区快照')!.click() })
    expect(host.textContent).toContain('此工作区有其他对话')
    expect(host.textContent).toContain('超过 8 MB')
    expect(checkpointRpc.mock.calls[0]?.[2]).toEqual({ agent: 'claude', threadId: 't', cwd: '/repo', turnId: 'user' })
    await act(async () => { button('确认回滚')!.click() })
    expect(checkpointRpc.mock.calls[1]?.[2]).toMatchObject({ confirmation: 'preview' })
    await act(async () => { button('撤销文件回滚')!.click() })
    expect(checkpointRpc.mock.calls[2]?.[2]).toMatchObject({ undoId: 'undo' })
    expect(checkpointRpc).toHaveBeenCalledTimes(3)
    await act(async () => { button('确认撤销回滚')!.click() })
    expect(checkpointRpc.mock.calls[3]?.[2]).toMatchObject({ confirmation: 'again', undoId: 'undo' })
    expect(host.textContent).toContain('已撤销文件回滚')
  })

  it('先试运行并说明范围，确认后才真正回滚', async () => {
    rewind.mockResolvedValueOnce(result({ error: '有 1 个链接类文件未恢复' })).mockResolvedValueOnce(result({ filesChanged: [] }))
    await render()
    expect(rewind.mock.calls.map(([, , dryRun]) => dryRun)).toEqual([true])
    expect(host.textContent).toContain('Bash 与子代理改动基本不回滚，对话不回退')
    expect(host.textContent).toContain('src/a.ts')
    expect(host.textContent).toContain('链接类文件未恢复')
    await act(async () => { button('确认回滚')!.click() })
    expect(rewind.mock.calls.map(([, , dryRun]) => dryRun)).toEqual([true, false])
    expect(host.textContent).toContain('文件已回滚')
  })

  it.each([
    ['不能回滚', result({ canRewind: false, error: '该轮没有可回滚的用户消息' }), '该轮没有可回滚的用户消息'],
    ['没有改动', result({ filesChanged: [] }), '没有需要回滚的文件'],
  ])('%s时不能确认', async (_name, preview, text) => {
    rewind.mockResolvedValue(preview)
    await render()
    expect(host.textContent).toContain(text)
    expect(button('确认回滚')!.disabled).toBe(true)
  })

  it('检查失败时显示原因并可重新检查', async () => {
    rewind.mockRejectedValueOnce(new Error('请先停止当前轮次')).mockResolvedValueOnce(result())
    await render()
    expect(host.textContent).toContain('请先停止当前轮次')
    await act(async () => { button('重新检查')!.click() })
    expect(host.textContent).toContain('src/a.ts')
    expect(rewind.mock.calls.every(([, , dryRun]) => dryRun)).toBe(true)
  })
})

describe('计划清单', () => {
  it('空清单不显示，展开后列出各步状态', async () => {
    await act(() => root.render(<PlanPanel plan={{ turnId: 'u', explanation: null, steps: [] }} running={false} />))
    expect(host.textContent).toBe('')
    await act(() => root.render(<PlanPanel running={false} plan={{ turnId: 'u', explanation: null, steps: [
      { step: '读代码', status: 'completed' }, { step: '改代码', status: 'inProgress' },
    ] }} />))
    expect(host.textContent).toContain('任务清单 1/2')
    expect(host.textContent).toContain('改代码')
    expect(host.querySelectorAll('li')).toHaveLength(0)
    await act(() => host.querySelector('button')!.click())
    expect(host.querySelectorAll('li')).toHaveLength(2)
  })
})
