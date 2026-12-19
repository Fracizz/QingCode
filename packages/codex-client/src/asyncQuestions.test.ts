import { expect, it } from 'vitest'
import { asyncQuestionAnswerState, asyncQuestionReply, chatQuestions } from './asyncQuestions'
import { itemViewFromRaw } from './conversationItems'
import type { ItemView } from './conversationState'

const ask = (id: string) => itemViewFromRaw({ type: 'agentMessage', id, text: '确认？', questions: [{ title: '确认？' }] }, 0, false)
const questionsOf = (item: ItemView) => item.kind === 'agent' ? item.asyncQuestions ?? [] : []
const user = (text: string, extra: Partial<Extract<ItemView, { kind: 'user' }>> = {}): ItemView =>
  ({ ...itemViewFromRaw({ type: 'userMessage', id: text, content: [{ type: 'text', text }] }, 0, false), ...extra } as ItemView)

it('改发普通消息会关闭此前未答的题，之后的新题和发送失败的消息不受影响', () => {
  const skipped = ask('skipped')
  const later = ask('later')
  const [first] = questionsOf(skipped)
  const [second] = questionsOf(later)
  const state = asyncQuestionAnswerState([skipped, user('不能直接一步到位吗'), later, user('失败的消息', { sendError: 'failed' })])
  expect([...state.answered]).toEqual([first!.id])
  expect(state.pending.size).toBe(0)
  expect(state.answered.has(second!.id)).toBe(false)
})

it('答题回复只关闭对应的题', () => {
  const one = ask('one')
  const two = ask('two')
  const reply = asyncQuestionReply(questionsOf(two), { [questionsOf(two)[0]!.id]: ['是'] })
  const state = asyncQuestionAnswerState([one, two, user(reply)])
  expect([...state.answered]).toEqual([questionsOf(two)[0]!.id])
})

it('待回答面板区分受理中的普通消息、保留的答案和已回显的回答', () => {
  const question = ask('one')
  const reply = asyncQuestionReply(questionsOf(question), { [questionsOf(question)[0]!.id]: ['是'] })
  expect(chatQuestions([], [question, user('新消息', { pending: true })]).outstanding).toBe(1)
  const pending = chatQuestions([], [question], [{ text: reply, error: '未知' }])
  expect(pending).toMatchObject({ tracked: 1, outstanding: 0, groups: [{ submitting: true, retained: true }] })
  expect(chatQuestions([], [question, user(reply)]).groups).toEqual([])
  expect(chatQuestions([], [question, user('新消息')]).groups).toEqual([])
})
