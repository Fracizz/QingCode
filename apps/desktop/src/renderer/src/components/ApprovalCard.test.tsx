// @vitest-environment jsdom
import type { ApprovalChange, ApprovalView } from '@qn/codex-client'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { subscribeOpen } from '../features/workspace/openers'
import { ApprovalCard } from './ApprovalCard'
import { TooltipProvider } from './primitives'
import { MessageFileContext } from './useMessageFileContext'

vi.mock('../lib/shiki', () => ({ highlightTokens: async () => null }))

let host: HTMLDivElement
let root: Root
const approval: ApprovalView = {
  requestId: 1, threadId: 't', kind: 'fileChange', title: '文件改动审批', detail: '需要写入\n/repo/a.ts',
  method: 'item/fileChange/requestApproval', raw: { params: { reason: '需要写入', grantRoot: '/repo/out' } },
}
const render = (changes?: ApprovalChange[]) => act(() => root.render(<TooltipProvider>
  <MessageFileContext.Provider value={{ targetId: 'ssh', cwd: '/repo' }}>
    <ApprovalCard approval={approval} changes={changes} onDecide={vi.fn()} />
  </MessageFileContext.Provider>
</TooltipProvider>))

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

it('逐个文件显示待写入的内容、类型和行数，并保留原因与写入目录', async () => {
  const open = vi.fn()
  const unsubscribe = subscribeOpen(open)
  await render([
    { path: '/repo/src/a.ts', kind: 'update', diff: '@@ -1 +1,2 @@\n-old\n+new\n+more' },
    { path: 'b.ts', kind: 'overwrite', diff: '@@ -1 +1 @@\n-x\n+y' },
    { path: '/repo/c.ts', kind: 'add', diff: '@@ -0,0 +1 @@\n+c' },
    { path: '/repo/d.ts', kind: 'update' },
  ])
  const sections = [...host.querySelectorAll('section section')]
  expect(sections.map((section) => section.firstElementChild?.textContent)).toEqual(['a.tssrc+2−1', 'b.ts覆盖+1−1', 'c.ts新增+1', 'd.ts'])
  expect(Array.from(sections[0]!.querySelectorAll('[data-diff-line]'), (line) => line.textContent)).toEqual(['-old', '+new', '+more'])
  expect(sections[3]!.textContent).toContain('没有提供改动内容')
  expect(host.textContent).toContain('需要写入\n同时请求写入目录 /repo/out')
  // 新文件还不存在，不提供打开。
  expect(sections.map((section) => !!section.querySelector('button[aria-label="打开文件"]'))).toEqual([true, true, false, true])
  await act(() => sections[1]!.querySelector<HTMLButtonElement>('button[aria-label="打开文件"]')!.click())
  unsubscribe()
  expect(open).toHaveBeenCalledExactlyOnceWith({ kind: 'file', targetId: 'ssh', path: '/repo/b.ts' })
})

it('清空已有文件时用文字说明，不显示空补丁', async () => {
  for (const diff of ['--- a/a.ts\n+++ b/a.ts\n@@ -1,0 +1,0 @@', undefined]) {
    await render([{ path: '/repo/a.ts', kind: 'overwrite', diff }])
    const section = host.querySelector('section section')!
    expect(section.textContent).toBe('a.ts覆盖文件将被清空')
    expect(section.querySelector('[data-diff-line]')).toBeNull()
  }
})

it('没有任何改动内容时退回文字说明', async () => {
  for (const changes of [undefined, [{ path: '/repo/a.ts', kind: 'update' }]]) {
    await render(changes)
    expect(host.querySelector('section section')).toBeNull()
    expect(host.querySelector('pre')?.textContent).toBe(approval.detail)
  }
})
