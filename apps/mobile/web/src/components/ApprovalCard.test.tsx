// @vitest-environment jsdom
import type { ApprovalChange, ApprovalView, ThreadView } from '@qn/codex-client'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApprovalCard } from './ApprovalCard'
import { PendingApprovals } from './PendingApprovals'

let host: HTMLDivElement
let root: Root
const render = (node: ReactNode) => act(() => root.render(node))

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const approval: ApprovalView = {
  requestId: 1, threadId: 't', itemId: 'edit', kind: 'fileChange', title: '文件改动审批', detail: '需要写入\n/repo/a.ts',
  method: 'item/fileChange/requestApproval', raw: { params: { reason: '需要写入', grantRoot: '/repo/out' } },
}
const card = (changes?: ApprovalChange[]) => render(<ApprovalCard approval={approval} changes={changes} agent="claude" submitting={false} offline={false} onDecide={vi.fn()} />)
const sections = () => [...host.querySelectorAll('.qn-surface section')]

it('逐个文件显示待写入的内容、类型和行数，没有内容时退回文字说明', async () => {
  await card([
    { path: '/repo/src/a.ts', kind: 'update', diff: '@@ -1 +1 @@\n-old\n+new\n@@ -9 +9 @@\n-x\n+y' },
    { path: '/repo/b.ts', kind: 'overwrite', diff: '@@ -1 +1 @@\n-x\n+y' },
    { path: '/repo/c.ts', kind: 'add', diff: '@@ -0,0 +1 @@\n+c' },
    { path: '/repo/d.ts', kind: 'update' },
  ])
  expect(sections().map((section) => section.firstElementChild?.textContent)).toEqual([
    '修改/repo/src/a.ts+2 −2', '覆盖/repo/b.ts+1 −1', '新增/repo/c.ts+1 −0', '修改/repo/d.ts'])
  expect(Array.from(sections()[0]!.querySelectorAll('.qn-diff-add, .qn-diff-remove'), (line) => line.textContent)).toEqual(['-old', '+new', '-x', '+y'])
  expect(sections()[0]!.querySelectorAll('.border-dashed')).toHaveLength(1)
  expect(host.textContent).not.toContain('@@')
  expect(sections()[3]!.textContent).toContain('没有提供改动内容')
  expect(host.textContent).toContain('需要写入\n同时请求写入目录 /repo/out')

  for (const changes of [undefined, [{ path: '/repo/a.ts', kind: 'update' }]]) {
    await card(changes)
    expect(sections()).toHaveLength(0)
    expect(host.querySelector('pre')?.textContent).toBe(approval.detail)
  }
})

it('清空已有文件时用文字说明，不显示空补丁', async () => {
  for (const diff of ['--- a/a.ts\n+++ b/a.ts\n@@ -1,0 +1,0 @@', undefined]) {
    await card([{ path: '/repo/a.ts', kind: 'overwrite', diff }])
    expect(sections().map((section) => section.textContent)).toEqual(['覆盖/repo/a.ts文件将被清空'])
  }
})

it('长改动从头显示，可继续展开', async () => {
  const diff = `@@ -0,0 +1,500 @@\n${Array.from({ length: 500 }, (_, index) => `+${index}`).join('\n')}`
  await card([{ path: '/repo/a.ts', kind: 'add', diff }])
  const lines = () => host.querySelectorAll('.qn-diff-add')
  expect(lines()).toHaveLength(199)
  expect(lines()[0]?.textContent).toBe('+0')
  await act(() => [...host.querySelectorAll('button')].find((button) => button.textContent === '再显示 301 行，还有 301 行')!.click())
  expect(lines()).toHaveLength(500)
})

it('待审批面板把条目里的改动传给卡片', async () => {
  const view: ThreadView = {
    id: 't', status: 'running', activeTurnId: 'turn', pendingApprovals: [approval],
    items: [{ kind: 'fileChange', id: 'edit', status: 'inProgress', changes: [{ path: '/repo/a.ts', kind: 'update', diff: '@@ -1 +1 @@\n-old\n+new' }] }],
  }
  await render(<PendingApprovals view={view} agent="codex" offline={false} />)
  expect(sections().map((section) => section.textContent)).toEqual(['修改/repo/a.ts+1 −1-old+new'])
})
