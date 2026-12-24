import { asyncQuestionReply, parseAsyncQuestions, type ItemView, type ThreadView, type TurnMeta } from '@qn/codex-client'
import { expect, it } from 'vitest'
import { approvalAttentionKey, createConversationDelivery, listedChanges, turnDelivery, unansweredDeliveryQuestions } from './turnDeliveryModel'

function turn(id: string, itemIds: string[]): TurnMeta {
  return { id, itemIds, startedAtMs: null, durationMs: null }
}

function thread(items: ItemView[], turns: TurnMeta[]): ThreadView {
  return { id: 'test-thread', status: 'idle', activeTurnId: null, pendingApprovals: [], items, turns }
}

function change(id: string, path: string, status = 'completed', diff: string | undefined = id, kind = 'update', authoritativeDiff?: true): ItemView {
  return { id, kind: 'fileChange', status, changes: [{ path, kind, ...(diff ? { diff } : {}), ...(authoritativeDiff ? { authoritativeDiff } : {}) }] }
}

function files(...items: ItemView[]) {
  return turnDelivery(thread(items, [turn('round', items.map(({ id }) => id))]), '/repo').files
}

function command(id: string, text: string, status = 'completed', exitCode: number | null = 0, cwd?: string): ItemView {
  return { id, kind: 'command', command: text, status, exitCode, output: '', cwd }
}

it('优先显示活动轮次，服务端尚未给出轮次时不沿用上一轮', () => {
  const view = thread([change('active-edit', 'active.ts'), change('latest-edit', 'latest.ts')], [
    turn('active', ['active-edit']), turn('latest', ['latest-edit']),
  ])
  expect(turnDelivery(view, '/repo').files).toEqual([{ path: '/repo/latest.ts', kind: 'update', diff: 'latest-edit' }])
  expect(turnDelivery({ ...view, status: 'running', activeTurnId: 'active' }, '/repo').files)
    .toEqual([{ path: '/repo/active.ts', kind: 'update', diff: 'active-edit' }])
  expect(turnDelivery({ ...view, status: 'running' }, '/repo')).toEqual({ files: [], listed: [], checks: [] })
  expect(turnDelivery({ ...view, status: 'running', activeTurnId: 'new' }, '/repo')).toEqual({ files: [], listed: [], checks: [] })
})

it('按目标文件合并已完成的改动，跳过失败和待完成的修改', () => {
  const items = [
    change('first-edit', 'src/Main.ts'),
    change('second-edit', 'c:/repo/src/main.ts'),
    change('failed-edit', 'src/Main.ts', 'failed'),
    change('pending-edit', 'pending.ts', 'inProgress'),
    change('other-edit', 'helper.ts'),
  ]
  const view = thread(items, [turn('round', [...items.map(({ id }) => id), 'unavailable-item'])])
  expect(turnDelivery(view, 'C:/repo').files).toEqual([
    { path: 'C:/repo/helper.ts', kind: 'update', diff: 'other-edit' },
    { path: 'c:/repo/src/main.ts', kind: 'update', diff: 'first-edit\nsecond-edit' },
  ])
})

it('区分新增和删除，本轮新建又删掉的文件不列出', () => {
  expect(files(change('create', 'new.ts', 'completed', 'a', 'add'), change('edit', 'new.ts', 'completed', 'b')))
    .toEqual([{ path: '/repo/new.ts', kind: 'add', diff: 'a\nb' }])
  expect(files(change('edit', 'old.ts'), change('remove', 'old.ts', 'completed', 'gone', 'delete')))
    .toEqual([{ path: '/repo/old.ts', kind: 'delete', diff: 'edit\ngone' }])
  expect(files(change('create', 'temp.ts', 'completed', 'a', 'add'), change('remove', 'temp.ts', 'completed', 'a', 'delete'))).toEqual([])
  // 用命令删掉的同样处理，原有文件标为删除并改看与 HEAD 的差异。
  expect(files(change('create', 'temp.ts', 'completed', 'a', 'add'), command('rm', 'rm temp.ts'))).toEqual([])
  expect(files(change('edit', 'old.ts'), command('rm', 'rm old.ts')))
    .toEqual([{ path: '/repo/old.ts', kind: 'delete', changes: 2, partialDiff: 'edit' }])
  expect(files(command('rm', 'rm old.ts'), change('rewrite', 'old.ts', 'completed', 'a', 'add')))
    .toEqual([{ path: '/repo/old.ts', kind: 'add', diff: 'a', numbered: true }])
})

it('有一处改动没记录到内容时不给出不完整的差异，行号只在全部来自真实文件时可用', () => {
  expect(files(change('edit', 'a.ts'), command('write', 'echo x >> a.ts'))).toEqual([{ path: '/repo/a.ts', changes: 2, partialDiff: 'edit' }])
  expect(files(command('write', 'echo x > b.ts'))).toEqual([{ path: '/repo/b.ts', changes: 1 }])
  expect(files(change('one', 'c.ts', 'completed', 'x', 'update', true), change('two', 'c.ts', 'completed', 'y', 'update', true)))
    .toEqual([{ path: '/repo/c.ts', kind: 'update', diff: 'x\ny', numbered: true }])
  expect(files(change('one', 'c.ts', 'completed', 'x', 'update', true), change('two', 'c.ts', 'completed', 'y'))[0]).not.toHaveProperty('numbered')
})

it('对话汇总合并各轮文件，验证只取最近有结果的一轮，新一轮没有记录时不清空', () => {
  const read = (items: ItemView[], turns: TurnMeta[], running = false) => {
    const view = thread(items, turns)
    const { files, checks } = createConversationDelivery()(running ? { ...view, status: 'running', activeTurnId: turns.at(-1)!.id } : view, '/repo')
    return [files.map(({ path, kind }) => `${path}:${kind}`), checks.map(({ label, status }) => `${label}:${status}`)]
  }
  const items = [
    change('new', 'a.ts', 'completed', '+a', 'add'), command('old-check', 'pnpm lint', 'failed', 1), command('stale', 'pnpm build', 'inProgress', null),
    change('edit', 'a.ts'), change('other', 'b.ts'), command('check', 'pnpm test'),
    { id: 'ask', kind: 'user', text: '提交' } as ItemView,
  ]
  const turns = [turn('one', ['new', 'old-check', 'stale']), turn('two', ['edit', 'other', 'check']), turn('three', ['ask'])]
  expect(read(items, turns)).toEqual([['/repo/b.ts:update', '/repo/a.ts:add'], ['pnpm test:passed']])
  expect(read(items, turns, true)).toEqual(read(items, turns))
  // 服务端还没给出新轮次的内容。
  expect(read(items.slice(0, 6), [...turns.slice(0, 2), turn('three', [])], true)).toEqual(read(items, turns))
  expect(read([items[2]!, items[6]!], [turn('one', ['stale']), turn('three', ['ask'])])).toEqual([[], []])
  expect(read([items[0]!, command('rm', 'rm a.ts')], [turn('one', ['new']), turn('two', ['rm'])])).toEqual([[], []])
})

it('流式回复更新时沿用上次的对话汇总，相关条目变化后重新计算', () => {
  const summarize = createConversationDelivery()
  const edited = change('edit', 'a.ts')
  const reply = (text: string, streaming = true): ItemView => ({ id: 'reply', kind: 'agent', text, streaming })
  const view = (...items: ItemView[]) => thread(items, [turn('round', items.map(({ id }) => id))])
  const first = summarize(view(edited, reply('a')), '/repo')
  expect(summarize(view(edited, reply('ab')), '/repo')).toBe(first)
  expect(summarize(view(edited, reply('ab', false)), '/repo')).not.toBe(first)
  expect(summarize(view(edited, change('more', 'b.ts')), '/repo').files).toHaveLength(2)
  expect(summarize(undefined, '/repo').files).toEqual([])
})

it('只展示可识别的验证，区分目录并保留同一命令重跑后的状态', () => {
  const items = [
    command('previous-test', 'pnpm check', 'failed', 1),
    command('check-other-cwd', 'pnpm check', 'failed', 1, '/repo/other'),
    command('repeated-test', "/bin/bash -lc 'pnpm check'"),
    command('no-result', 'go test ./...', 'completed', null),
    command('compound', 'pnpm test || true'),
    command('help', 'pnpm test --help'),
    command('version', 'vitest --version'),
    command('file-exists', 'test -f file.txt'),
    command('unrelated', 'git status'),
    command('build', '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "pnpm.cmd --filter @qn/mobile build:web"', 'inProgress', null),
  ]
  const checks = turnDelivery(thread(items, [turn('round', items.map(({ id }) => id))]), '/repo').checks
  expect(checks.map(({ command: { id }, label, status }) => ({ id, label, status }))).toEqual([
    { id: 'check-other-cwd', label: 'pnpm check', status: 'failed' },
    { id: 'build', label: 'pnpm.cmd --filter @qn/mobile build:web', status: 'running' },
    { id: 'repeated-test', label: 'pnpm check', status: 'passed' },
  ])
})

it('最新一次没有结果时，不沿用同一验证命令之前的通过状态', () => {
  const items = [command('first', 'pnpm -r test'), command('retry', 'pnpm -r test', 'completed', null)]
  expect(turnDelivery(thread(items, [turn('round', ['first'])]), '/repo').checks).toHaveLength(1)
  expect(turnDelivery(thread(items, [turn('round', ['first', 'retry'])]), '/repo').checks).toEqual([])
})

it('异步提问链接到仍待回答的消息，忽略已回显或排队的答案', () => {
  const asyncQuestions = parseAsyncQuestions('message', [{ title: '已回答的问题' }, { title: '待回显的问题' }, { title: '仍待回答的问题' }])
  const [answered, queued, outstanding] = asyncQuestions
  const items: ItemView[] = [
    { id: 'message', kind: 'agent', text: '', streaming: false, asyncQuestions },
    { id: 'answer', kind: 'user', text: '答案', answeredQuestions: [
      { questionItemId: answered!.id, question: answered!.question, answer: '答案' },
    ] },
    { id: 'failed-answer', kind: 'user', text: '发送失败', sendError: 'failed', answeredQuestions: [
      { questionItemId: outstanding!.id, question: outstanding!.question, answer: '发送失败' },
    ] },
  ]
  const queue = [{ text: asyncQuestionReply(asyncQuestions, { [queued!.id]: ['排队中的答案'] }) }]
  expect(unansweredDeliveryQuestions(items, queue)).toEqual([{ itemId: 'message', text: '仍待回答的问题' }])
  expect(unansweredDeliveryQuestions(items, [...queue, { text: asyncQuestionReply(asyncQuestions, { [outstanding!.id]: ['新答案'] }) }]))
    .toEqual([])
  expect(approvalAttentionKey('1')).not.toBe(approvalAttentionKey(1))
})

it('只补本轮清单中缺少记录的文件，保留已记录的补丁和 Windows 实际路径', () => {
  const text = '文件在 `docs/reports` 下：\n- `notes.md`\n- `flow.svg`\n- `flow.svg`\n- `gone.txt`'
  const reply = { kind: 'agent', id: 'answer', streaming: false, text } as const
  const items = [change('edit', 'docs/reports/notes.md'), change('new', 'docs/reports/gone.txt', 'completed', '+hi', 'add'),
    change('delete', 'docs/reports/gone.txt', 'completed', '-hi', 'delete'), reply]
  const turns = [turn('round', items.map(({ id }) => id))]
  const cwd = 'D:\\code\\nem-panel'
  const result = turnDelivery(thread(items, turns), cwd)
  expect(result.files).toEqual([{ path: cwd + '\\docs\\reports\\notes.md', kind: 'update', diff: 'edit' }])
  expect(result.listed).toEqual([cwd + '\\docs\\reports\\flow.svg'])
  expect(listedChanges(result.listed, { root: 'd:/code', files: [
    { path: 'nem-panel/docs/reports/FLOW.svg', index: 'A', worktree: 'M', conflict: false },
  ] })).toEqual([{ path: result.listed[0], kind: 'add' }])
  expect(turnDelivery(thread([{ ...reply, streaming: true }], turns), cwd).listed).toEqual([])
})
