import { asyncQuestionReply, parseAsyncQuestions, type ItemView, type ThreadView, type TurnMeta } from '@qn/codex-client'
import { expect, it } from 'vitest'
import { approvalAttentionKey, turnDelivery, unansweredDeliveryQuestions } from './turnDeliveryModel'

function turn(id: string, itemIds: string[]): TurnMeta {
  return { id, itemIds, startedAtMs: null, durationMs: null }
}

function thread(items: ItemView[], turns: TurnMeta[]): ThreadView {
  return { id: 'test-thread', status: 'idle', activeTurnId: null, pendingApprovals: [], items, turns }
}

function change(id: string, path: string, status = 'completed', diff = id): ItemView {
  return { id, kind: 'fileChange', status, changes: [{ path, diff, kind: 'update' }] }
}

function command(id: string, text: string, status = 'completed', exitCode: number | null = 0, cwd?: string): ItemView {
  return { id, kind: 'command', command: text, status, exitCode, output: '', cwd }
}

it('优先显示活动轮次，服务端尚未给出轮次时不沿用上一轮', () => {
  const view = thread([change('active-edit', 'active.ts'), change('latest-edit', 'latest.ts')], [
    turn('active', ['active-edit']), turn('latest', ['latest-edit']),
  ])
  expect(turnDelivery(view, '/repo').files).toEqual([{ path: '/repo/latest.ts', diff: 'latest-edit' }])
  expect(turnDelivery({ ...view, status: 'running', activeTurnId: 'active' }, '/repo').files)
    .toEqual([{ path: '/repo/active.ts', diff: 'active-edit' }])
  expect(turnDelivery({ ...view, status: 'running' }, '/repo')).toEqual({ files: [], checks: [] })
  expect(turnDelivery({ ...view, status: 'running', activeTurnId: 'new' }, '/repo')).toEqual({ files: [], checks: [] })
})

it('按目标文件去重并保留最新已完成的差异，跳过失败和待完成的修改', () => {
  const items = [
    change('first-edit', 'src/Main.ts'),
    change('second-edit', 'c:/repo/src/main.ts'),
    change('failed-edit', 'src/Main.ts', 'failed'),
    change('pending-edit', 'pending.ts', 'inProgress'),
    change('other-edit', 'helper.ts'),
  ]
  const view = thread(items, [turn('round', [...items.map(({ id }) => id), 'unavailable-item'])])
  expect(turnDelivery(view, 'C:/repo').files).toEqual([
    { path: 'C:/repo/helper.ts', diff: 'other-edit' },
    { path: 'c:/repo/src/main.ts', diff: 'second-edit' },
  ])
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
