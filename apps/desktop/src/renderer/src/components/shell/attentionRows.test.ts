import { expect, it } from 'vitest'
import type { ThreadAttentionEntry } from '@qn/protocol'
import { LOCAL_TARGET, type Project } from '../../../../shared/backendApi'
import type { ThreadSummary } from '../../lib/threads'
import { attentionRows } from './attentionRows'

const entry = (threadId: string, at: number, value: Partial<ThreadAttentionEntry> = {}): ThreadAttentionEntry =>
  ({ agent: 'codex', threadId, at, approvals: 0, questions: 0, failed: false, ...value })
const thread = (id: string, cwd: string): ThreadSummary => ({ id, title: id, preview: '', cwd, updatedAt: 1, agent: 'codex' })
const project: Project = { id: 'p', targetId: 'local', name: 'App', path: '/repo', lastOpenedAt: 0, trusted: true }
const list = (cwd: string | null, threads: ThreadSummary[]) => ({ targetId: 'local', cwd, threads, loading: false, error: null })
const rows = (entries: ThreadAttentionEntry[], lists: ReturnType<typeof list>[] = [], parents: Record<string, string> = {}) => attentionRows({
  snapshot: { local: entries, offline: [entry('x', 9, { approvals: 1 })] }, targets: [LOCAL_TARGET],
  threadLists: Object.fromEntries(lists.map((value, index) => [index, value])),
  projects: () => [project], mainThread: ({ threadId }) => parents[threadId] ?? threadId,
})

it('等待答复的排在失败之前，同类按时间从新到旧，已删除的目标不列出', () => {
  expect(rows([entry('failed', 9, { failed: true }), entry('old', 1, { approvals: 1 }), entry('ask', 5, { questions: 1 }),
    entry('stopped', 3, { failed: true, interrupted: true })]).map(({ threadId, status }) => [threadId, status]))
    .toEqual([['ask', 'input'], ['old', 'pending'], ['failed', 'failed'], ['stopped', 'interrupted']])
})

it('子代理的审批归到主对话，同一主对话只列一次', () => {
  const [row, ...rest] = rows([entry('main', 9, { failed: true }), entry('child', 2, { approvals: 1 })], [], { child: 'main' })
  expect(rest).toEqual([])
  expect(row).toMatchObject({ threadId: 'main', status: 'pending' })
})

it('优先取列出对话的项目，工作树里的对话按目录归属，列表没加载时不带标题', () => {
  const found = rows([entry('a', 3, { approvals: 1 }), entry('b', 2, { approvals: 1 }), entry('c', 1, { approvals: 1 })],
    [list(null, [thread('a', '/elsewhere'), thread('b', '/repo/sub')]), list('/repo', [thread('a', '/elsewhere')])])
  expect(found.map(({ thread: item, project: owner }) => [item?.title, owner?.name])).toEqual([['a', 'App'], ['b', 'App'], [undefined, undefined]])
})
