// @vitest-environment jsdom
import type { ApprovalView, ThreadView } from '@qn/codex-client'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useApp } from '../store'
import { TranscriptRows } from './ChatTranscript'
import { PendingApprovals } from './PendingApprovals'
import { RunStrip } from './RunStrip'
import { TurnSummary } from './TurnSummary'

let host: HTMLDivElement
let root: Root
const initial = useApp.getState()
const render = (node: ReactNode) => act(() => root.render(node))
const button = (name: string) => [...host.querySelectorAll('button')]
  .find((node) => (node.getAttribute('aria-label') ?? node.textContent) === name)!

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useApp.setState(initial, true)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const approval = (requestId: number, detail: string, questions?: ApprovalView['questions']): ApprovalView => ({
  requestId, threadId: 't', kind: 'command', title: '命令执行审批', detail, questions,
  method: 'item/commandExecution/requestApproval', raw: { params: {} },
})
const viewOf = (pendingApprovals: ApprovalView[]): ThreadView =>
  ({ id: 't', status: 'running', activeTurnId: 'turn', items: [], pendingApprovals })

it('审批一次显示一条，可前后翻看和收起，决定只作用于当前这条', async () => {
  const respondApproval = vi.fn(async () => true)
  useApp.setState({ respondApproval })
  const show = (list: ApprovalView[], agent: 'codex' | 'claude' = 'codex') =>
    render(<PendingApprovals view={viewOf(list)} agent={agent} offline={false} />)
  const asked = approval(9, '提问', [{ id: 'q', header: '', question: '选哪个', options: [] }] as never)
  await show([asked])
  expect(host.innerHTML).toBe('')

  await show([asked, approval(1, 'pnpm test'), approval(2, 'git status')])
  expect(host.querySelectorAll('.qn-approval')).toHaveLength(1)
  expect(host.textContent).toContain('pnpm test')
  expect(host.textContent).toContain('1/2')
  await act(() => button('下一项审批').click())
  expect(host.textContent).toContain('git status')

  const dock = () => host.querySelector('.qn-approval-dock')!
  await act(() => button('收起审批').click())
  expect(dock().hasAttribute('data-collapsed')).toBe(true)
  await act(() => button('展开审批').click())
  await act(() => button('拒绝').click())
  expect(respondApproval).toHaveBeenCalledExactlyOnceWith(2, 'decline')

  // 收起只对那一条有效，后来的请求要展开给用户看。
  await act(() => button('收起审批').click())
  await show([approval(3, 'rm -rf dist')], 'claude')
  expect(dock().hasAttribute('data-collapsed')).toBe(false)
  expect(button('允许').className).toContain('qn-button-primary')
  expect(host.querySelectorAll('.qn-button-primary')).toHaveLength(1)
})

it('状态条显示命令和用时，时钟落后时不显示负数，有清单才可点', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
  const open = vi.fn()
  await render(<RunStrip text="Codex 正在执行命令…" command="pnpm test" since={58_000} onOpen={open} />)
  expect(host.querySelector('[role="status"]')?.textContent).toBe('Codex 正在执行命令…')
  expect(host.textContent).toContain('pnpm test')
  expect(host.textContent).toContain('42s')
  await act(() => vi.advanceTimersByTime(3000))
  expect(host.textContent).toContain('45s')
  await act(() => host.querySelector('button')!.click())
  expect(open).toHaveBeenCalledOnce()

  await render(<RunStrip text="pi 正在思考…" since={500_000} />)
  expect(host.querySelector('button')).toBeNull()
  expect(host.textContent).toBe('pi 正在思考…')
})

it('本轮结果用一行汇总改动和验证，展开后可打开差异', async () => {
  const openDiff = vi.fn()
  const actions = { cwd: '/repo', openFile: vi.fn(), openDiff }
  const diff = '@@ -1,1 +1,2 @@\n-old\n+new\n+more\n'
  const viewWith = (exitCode: number, secondDiff?: string): ThreadView => ({
    id: 't', status: 'idle', activeTurnId: null, pendingApprovals: [],
    items: [
      { kind: 'fileChange', id: 'f', status: 'completed', changes: [
        { path: 'src/a.ts', kind: 'update', diff }, { path: 'src/b.ts', kind: 'update', diff: secondDiff }] },
      { kind: 'command', id: 'c', command: 'pnpm test', output: '', status: exitCode ? 'failed' : 'completed', exitCode },
    ] as ThreadView['items'],
    turns: [{ id: 'turn', outcome: 'completed', startedAtMs: null, durationMs: null, itemIds: ['f', 'c'] }],
  })
  await render(<TurnSummary view={viewWith(0, diff)} actions={actions} />)
  const summary = host.querySelector('summary')!
  expect(summary.textContent).toBe('改了 2 个文件+4 −2验证通过')
  const details = host.querySelector('details')!
  await act(() => { details.open = true; details.dispatchEvent(new Event('toggle')) })
  await act(() => button('查看 a.ts 的差异').click())
  expect(openDiff).toHaveBeenCalledExactlyOnceWith('/repo/src/a.ts', diff)

  // 有文件没有差异内容时不给出偏小的合计。
  await render(<TurnSummary view={viewWith(1)} actions={actions} />)
  expect(host.querySelector('summary')!.textContent).toBe('改了 2 个文件1 项验证失败')
  await render(<TurnSummary view={{ ...viewWith(0), items: [] }} actions={actions} />)
  expect(host.innerHTML).toBe('')
})

it('用户消息紧跟工作过程时合成一行，中间夹着命令摘要时保持两行', async () => {
  const user = { kind: 'user', id: 'u', text: '检查项目' } as const
  const work = { kind: 'work', key: 'w', durationMs: 3000, entries: [], reply: undefined }
  const show = (trail?: unknown[]) => render(<TranscriptRows chatKey="c" fileActions={{ cwd: '', openFile: vi.fn(), openDiff: vi.fn() }}
    timeline={[{ kind: 'visible', key: 'u', block: { kind: 'item', item: user }, trail, finalReply: false }, work] as never}
    firstVisible={0} lastVisible={2} enterFrom={Infinity} onQuote={vi.fn()} messageOptions={() => ({})} />)
  await show()
  expect(host.querySelectorAll('[data-joined]')).toHaveLength(2)
  expect(button('复制消息')).toBeDefined()
  expect(host.textContent).toContain('工作了 3s')
  await show([{ kind: 'command', id: 'c', command: 'ls', output: '', status: 'completed' }])
  expect(host.querySelectorAll('[data-joined]')).toHaveLength(0)
})
