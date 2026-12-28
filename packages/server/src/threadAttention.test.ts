import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ASYNC_QUESTION_REPLY_END, ASYNC_QUESTION_REPLY_START, asyncQuestionId } from '../../protocol/src/asyncQuestions'
import { directAgentRequest } from './direct/agentPolicy'
import { ThreadAttention } from './threadAttention'
import { AgentHostError } from './agentHost'

let directory: string
const publish = vi.fn()
const log = vi.fn()
const open = (read?: ConstructorParameters<typeof ThreadAttention>[4]) => new ThreadAttention(directory, publish, log, () => 100, read)

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-thread-attention-'))
  publish.mockClear()
  log.mockClear()
})

afterEach(() => fs.rmSync(directory, { force: true, recursive: true }))

const pendingQuestion = (id: string) => ({ type: 'agentMessage', id, questions: [{ title: '确认？' }] })
const answerEcho = (id: string) => ({ type: 'userMessage', content: [{ type: 'text', text: `${ASYNC_QUESTION_REPLY_START}\n${JSON.stringify([
  { questionItemId: asyncQuestionId(id, 0), question: '确认？', answer: '是' },
])}\n${ASYNC_QUESTION_REPLY_END}` }] })
const liveItem = (threadId: string, item: unknown) => ({ method: 'item/completed', params: { threadId, item } })
const reverted = (threadId: string) => ({ method: 'thread/reverted', params: { threadId } })

it('回退按新历史移除被撤销的题，恢复回答被撤销的旧题，并合并期间的新题及回答', async () => {
  let lastPage!: (value: unknown) => void
  const read = vi.fn().mockResolvedValueOnce({ data: [{ items: [pendingQuestion('old'), pendingQuestion('answered')] }], nextCursor: 'next' })
    .mockImplementationOnce(() => new Promise((resolve) => { lastPage = resolve }))
  const service = open(read)
  service.observe('codex', reverted('untracked'))
  expect(read).not.toHaveBeenCalled()
  service.observe('codex', liveItem('t', pendingQuestion('old')))
  service.observe('codex', liveItem('t', answerEcho('old')))
  service.observe('codex', liveItem('t', pendingQuestion('removed-by-revert')))
  service.observe('codex', reverted('t'))
  await vi.waitFor(() => expect(read).toHaveBeenLastCalledWith('t', 'next', 8))
  service.observe('codex', liveItem('t', pendingQuestion('live')))
  service.observe('codex', liveItem('t', pendingQuestion('rapidly-answered')))
  service.observe('codex', liveItem('t', answerEcho('rapidly-answered')))
  lastPage({ data: [{ items: [answerEcho('answered'), pendingQuestion('rapidly-answered')] }], nextCursor: null })
  await vi.waitFor(() => {
    const disk = JSON.parse(fs.readFileSync(path.join(directory, 'thread-attention.json'), 'utf8')) as { questions: object }[]
    expect(Object.keys(disk[0]!.questions).sort()).toEqual([asyncQuestionId('live', 0), asyncQuestionId('old', 0)])
  })
})

it('新回退与进程退出会失效旧历史，超限时缩小页长，重读失败保留现有记录', async () => {
  let oldPage!: (value: unknown) => void
  const read = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { oldPage = resolve }))
    .mockRejectedValueOnce(new AgentHostError('agent_response_too_large', 'limit'))
    .mockRejectedValueOnce(new Error('offline'))
  const service = open(read)
  service.observe('codex', liveItem('t', pendingQuestion('previous')))
  service.observe('codex', reverted('t'))
  service.observe('codex', reverted('t'))
  await vi.waitFor(() => expect(log).toHaveBeenCalledWith('对话回退后待答记录校验失败'))
  expect(read.mock.calls).toEqual([['t', null, 8], ['t', null, 8], ['t', null, 4]])
  oldPage({ data: [], nextCursor: null })
  await Promise.resolve()
  expect(service.list()).toMatchObject([{ threadId: 't', questions: 1 }])

  let afterExit!: (value: unknown) => void
  read.mockImplementationOnce(() => new Promise((resolve) => { afterExit = resolve }))
  service.observe('codex', reverted('t'))
  service.exited('codex')
  afterExit({ data: [], nextCursor: null })
  await Promise.resolve()
  expect(service.list()).toMatchObject([{ threadId: 't', questions: 1 }])
})

it('只撤销回答会恢复收件箱里已经消失的待答项', async () => {
  const question = pendingQuestion('answered')
  const read = vi.fn().mockResolvedValue({ data: [{ items: [question] }], nextCursor: null })
  const service = open(read)
  service.observe('codex', liveItem('t', question))
  service.observe('codex', liveItem('t', answerEcho('answered')))
  expect(service.list()).toEqual([])
  service.observe('codex', reverted('t'))
  await vi.waitFor(() => expect(service.list()).toMatchObject([{ threadId: 't', questions: 1 }]))
})

it('异步提问按 Agent 与会话匹配，回显后重复 turn/completed 不复活', () => {
  const service = open()
  const question = { type: 'agentMessage', id: 'q', questions: [{ title: '确认？' }] }
  const turn = { method: 'turn/completed', params: { threadId: 't', turn: { id: 'round', items: [question], status: 'completed' } } }
  service.observe('codex', { method: 'item/completed', params: { threadId: 't', item: question } })
  service.observe('claude', turn)
  expect(open().list()).toEqual([{ agent: 'codex', threadId: 't', approvals: 0, questions: 1, failed: false, at: 100 }])
  const replies = [{ questionItemId: asyncQuestionId('q', 0), question: '确认？', answer: '是' }]
  const text = `${ASYNC_QUESTION_REPLY_START}\n${JSON.stringify(replies)}\n${ASYNC_QUESTION_REPLY_END}`
  const reply = { type: 'userMessage', content: [{ type: 'text', text }] }
  service.observe('codex', { method: 'item/completed', params: { threadId: 'other-thread', item: reply } })
  expect(service.list()[0]?.questions).toBe(1)
  service.observe('codex', { method: 'item/completed', params: { threadId: 't', item: reply } })
  service.observe('codex', turn)
  expect(service.list()).toEqual([])
  expect(open().list()).toEqual([])
})

it('改发普通消息会跳过此前未答的题，重复的 turn/completed 不清掉之后的新题', () => {
  const service = open()
  const plain = { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: '不能直接一步到位吗' }] }
  service.observe('codex', liveItem('t', pendingQuestion('skipped')))
  service.observe('codex', liveItem('t', plain))
  expect(service.list()).toEqual([])
  service.observe('codex', liveItem('t', pendingQuestion('later')))
  service.observe('codex', { method: 'turn/completed', params: { threadId: 't', turn: { id: 'round', items: [plain, pendingQuestion('later')], status: 'completed' } } })
  expect(open().list()).toMatchObject([{ threadId: 't', questions: 1 }])
  service.observe('codex', liveItem('t', { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: '继续' }] }))
  expect(open().list()).toEqual([])
})

it('回退后按历史重建时，普通消息之前的题不再待答', async () => {
  const plain = { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: '换个思路' }] }
  const read = vi.fn().mockResolvedValue({ data: [{ items: [pendingQuestion('skipped'), plain, pendingQuestion('open')] }], nextCursor: null })
  const service = open(read)
  service.observe('codex', liveItem('t', pendingQuestion('skipped')))
  service.observe('codex', reverted('t'))
  await vi.waitFor(() => expect(read).toHaveBeenCalled())
  await vi.waitFor(() => {
    const disk = JSON.parse(fs.readFileSync(path.join(directory, 'thread-attention.json'), 'utf8')) as { questions: object }[]
    expect(Object.keys(disk[0]!.questions)).toEqual([asyncQuestionId('open', 0)])
  })
})

it('临时侧聊、归档会话不进收件箱，归档期间收到的新问题可在恢复后处理', () => {
  const service = open()
  const thread = { threadId: 't' }
  service.observe('pi', { method: 'thread/started', params: { thread: { id: 'side', ephemeral: true } } })
  const request = (threadId: string, id: number) => ({ method: 'item/tool/requestUserInput', id, params: {
    threadId, turnId: null, questions: [{ question: '继续？' }],
  } })
  service.observe('pi', request('side', 1))
  service.observe('pi', request('t', 2))
  expect(service.list()).toMatchObject([{ threadId: 't', questions: 1 }])
  service.observe('pi', { method: 'thread/archived', params: thread })
  service.observe('pi', request('t', 3))
  expect(service.list()).toEqual([])
  service.observe('pi', { method: 'thread/unarchived', params: thread })
  expect(service.list()).toMatchObject([{ threadId: 't', questions: 2 }])
  service.observe('pi', { method: 'thread/closed', params: thread })
  expect(service.list()).toEqual([])
})

it('区分能回答的 MCP 表单、只可拒绝的表单和 URL 请求', () => {
  const service = open()
  const params = { threadId: 't', turnId: 'u', requestedSchema: { properties: { text: { type: 'string' } } } }
  for (const [id, mode] of ['form', 'openai/form', 'openaiForm', undefined].entries()) {
    service.observe('codex', { method: 'mcpServer/elicitation/request', id, params: { ...params, mode } })
  }
  service.observe('codex', { method: 'mcpServer/elicitation/request', id: 4, params: { ...params, mode: 'url' } })
  service.observe('codex', { method: 'mcpServer/elicitation/request', id: 5, params: {
    ...params, mode: 'form', requestedSchema: { properties: { text: { type: 'object' } }, required: ['text'] },
  } })
  expect(service.list()).toMatchObject([{ approvals: 2, questions: 4 }])
  service.observe('codex', { method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status: 'completed' } } })
  expect(service.list()).toEqual([])
})

it('失败回执只能确认已观察的失败，且随后成功的轮次会移除失败', () => {
  const service = open()
  const end = (id: string, status: string) => ({ method: 'turn/completed', params: { threadId: 't', turn: { id, status } } })
  service.observe('claude', end('first', 'failed'))
  expect(service.failureAt('claude', 't')).toBe(100)
  service.observe('claude', end('second', 'failed'))
  service.clearFailure('claude', 't', 100)
  expect(open().list()[0]).toMatchObject({ failed: true, failedAt: 101 })
  service.clearFailure('claude', 't', 101)
  expect(service.list()).toEqual([])
  service.observe('claude', end('third', 'failed'))
  service.observe('claude', end('fourth', 'completed'))
  expect(service.list()).toEqual([])
})

it('意外中断沿用失败的已读规则并跨重启保留，之后真正失败时不再算中断', () => {
  open().interrupted('pi', 't')
  const service = open()
  expect(service.list()).toMatchObject([{ failed: true, failedAt: 100, interrupted: true }])
  service.observe('pi', { method: 'turn/completed', params: { threadId: 't', turn: { id: 'a', status: 'failed' } } })
  expect(service.list()[0]).not.toHaveProperty('interrupted')
  service.interrupted('pi', 't')
  service.clearFailure('pi', 't', service.failureAt('pi', 't')!)
  expect(service.list()).toEqual([])
})

it('直连 Codex 允许经校验的目标字段，其他 Agent 和非用户来源拒绝', () => {
  const params = { threadId: 't', sandbox: 'danger-full-access' }
  expect(directAgentRequest('codex', 'thread/goal/get', { params })).toEqual({ params: { threadId: 't' } })
  expect(directAgentRequest('claude', 'thread/goal/get', { params })).toBeNull()
  expect(directAgentRequest('codex', 'thread/goal/clear', { params: { threadId: 't', origin: 'automatic' } })).toBeNull()
  expect(directAgentRequest('codex', 'thread/goal/clear', { params: { threadId: 't', origin: 'user' } })).not.toBeNull()
})

it('关闭的异步题不再待答，重启、重放和回退后都不恢复', async () => {
  const id = asyncQuestionId('closed', 0)
  const read = vi.fn().mockResolvedValue({ data: [{ items: [pendingQuestion('closed'), pendingQuestion('open')] }], nextCursor: null })
  const service = open(read)
  service.observe('codex', liveItem('t', pendingQuestion('closed')))
  service.dismiss('codex', 't', [id])
  expect(publish).toHaveBeenLastCalledWith({ agent: 'codex', threadId: 't', entry: null, dismissed: [id] })
  const restarted = open(read)
  expect(restarted.dismissed()).toEqual([{ agent: 'codex', threadId: 't', dismissed: [id] }])
  restarted.observe('codex', liveItem('t', pendingQuestion('closed')))
  expect(restarted.list()).toEqual([])
  restarted.observe('codex', liveItem('t', pendingQuestion('open')))
  restarted.observe('codex', reverted('t'))
  await vi.waitFor(() => expect(read).toHaveBeenCalled())
  await Promise.resolve()
  expect(restarted.list()).toMatchObject([{ threadId: 't', questions: 1 }])
  restarted.observe('codex', { method: 'thread/deleted', params: { threadId: 't' } })
  expect(open().dismissed()).toEqual([])
})

it('Agent 受理回答后撤下待答标记，被拒绝时保留，本轮结束仍未回显则恢复', () => {
  const service = open()
  const submit = (id: number) => service.submitting('codex', 7, { id, method: 'turn/steer',
    params: { threadId: 't', input: answerEcho('q').content } })
  service.observe('codex', liveItem('t', pendingQuestion('q')))
  submit(1)
  service.replied('codex', 8, { id: 1, result: {} })
  service.replied('codex', 7, { id: 1, error: { code: -32600 } })
  expect(service.list()).toMatchObject([{ questions: 1 }])
  submit(2)
  service.replied('codex', 7, { id: 2, result: { turnId: 'round' } })
  expect(service.list()).toEqual([])
  // 只收起标记，重启后仍以回显为准。
  expect(open().list()).toMatchObject([{ questions: 1 }])
  service.observe('codex', { method: 'turn/completed', params: { threadId: 't', turn: { id: 'round', status: 'interrupted' } } })
  expect(publish).toHaveBeenLastCalledWith({ agent: 'codex', threadId: 't', entry: expect.objectContaining({ questions: 1 }) })
  submit(3)
  service.replied('codex', 7, { id: 3, result: { turnId: 'next' } })
  service.observe('codex', liveItem('t', answerEcho('q')))
  service.observe('codex', { method: 'turn/completed', params: { threadId: 't', turn: { id: 'next', status: 'completed' } } })
  expect(service.list()).toEqual([])
  expect(open().list()).toEqual([])
})

it('通知只可回复尚未处理的原始异步问题，其他题仍待答也不复用', () => {
  const service = open()
  for (const id of ['first', 'second']) service.observe('codex', liveItem('t', pendingQuestion(id)))
  expect(service.questionPending('codex', 't', asyncQuestionId('first', 0))).toBe(true)
  service.observe('codex', liveItem('t', answerEcho('first')))
  expect(service.questionPending('codex', 't', asyncQuestionId('first', 0))).toBe(false)
  expect(service.questionPending('codex', 't', asyncQuestionId('second', 0))).toBe(true)
  service.dismiss('codex', 't', [asyncQuestionId('second', 0)])
  expect(service.questionPending('codex', 't', asyncQuestionId('second', 0))).toBe(false)
})
