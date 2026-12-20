import { describe, expect, it } from 'vitest'
import { approvalChanges, approvalNote } from './approvalChanges'
import { PATCH_OUTPUT_KIND } from './conversationItems'
import type { ApprovalView, ItemView } from './conversationState'

const approval = (params: object, kind: ApprovalView['kind'] = 'fileChange'): ApprovalView => (
  { requestId: 1, threadId: 't', itemId: 'f', kind, title: '', detail: '', method: '', raw: { id: 1, params } } as unknown as ApprovalView)
const recorded = (...changes: Extract<ItemView, { kind: 'fileChange' }>['changes']) => (
  { items: [{ kind: 'fileChange', id: 'f', status: 'inProgress', changes }] as ItemView[] })
const added = '@@ -0,0 +1,1 @@\n+x'

describe('审批里的文件改动', () => {
  it('Codex 请求只有条目 ID，取对应条目的全部改动，不含补丁输出', () => {
    const view = recorded({ path: 'a', kind: 'add', diff: added }, { path: 'b', kind: 'delete' }, { path: '', kind: PATCH_OUTPUT_KIND, diff: 'Success' })
    expect(approvalChanges(view, approval({}))).toEqual([{ path: 'a', kind: 'add', diff: added }, { path: 'b', kind: 'delete' }])
  })

  it('Claude 请求自带内容，支持多文件，覆盖写入单独标记', () => {
    const fileChanges = {
      a: { type: 'update', unified_diff: '@@ -1 +1 @@\n-x\n+y', move_path: null }, b: { type: 'add', content: 'x\n' },
      c: { type: 'add', content: 'x\n', overwrite: true }, d: { type: 'delete', content: 'x\n' },
    }
    expect(approvalChanges(recorded({ path: 'other', kind: 'update', diff: 'other' }), approval({ fileChanges }))).toEqual([
      { path: 'a', kind: 'update', diff: '@@ -1 +1 @@\n-x\n+y' }, { path: 'b', kind: 'add', diff: added },
      { path: 'c', kind: 'overwrite', diff: added }, { path: 'd', kind: 'delete', diff: '@@ -1,1 +0,0 @@\n-x' },
    ])
  })

  it('请求没有内容时用条目里的，清空已有文件仍标为覆盖', () => {
    const view = recorded({ path: 'a', kind: 'add', diff: added })
    expect(approvalChanges(view, approval({ fileChanges: { a: { type: 'update' } } }))).toEqual([{ path: 'a', kind: 'add', diff: added }])
    expect(approvalChanges(view, approval({ fileChanges: { a: { type: 'add', content: '', overwrite: true } } })))
      .toEqual([{ path: 'a', kind: 'overwrite', diff: added }])
  })

  it('两处都取不到时只有路径，其他审批没有改动', () => {
    const fileChanges = { a: { type: 'update' } }
    expect(approvalChanges(undefined, approval({ fileChanges }))).toEqual([{ path: 'a', kind: 'update' }])
    expect(approvalChanges({ items: [] }, approval({}))).toEqual([])
    expect(approvalChanges(recorded({ path: 'a', kind: 'add', diff: added }), approval({ fileChanges }, 'command'))).toEqual([])
  })
})

it('审批说明列出原因和请求写入的目录，Claude 重复给出的原因只显示一次', () => {
  expect(approvalNote(approval({ reason: '需要写入', grantRoot: '/srv/app' }))).toBe('需要写入\n同时请求写入目录 /srv/app')
  expect(approvalNote(approval({ grantRoot: 'C:\\work' }))).toBe('同时请求写入目录 C:\\work')
  for (const reason of ['需要写入', '/etc/hosts 不在允许的目录内']) expect(approvalNote(approval({ reason, grantRoot: reason }))).toBe(reason)
  expect(approvalNote(approval({ reason: null, grantRoot: null }))).toBe('')
})
