import { expect, it } from 'vitest'
import { asyncQuestionAnswerState, asyncQuestionReply } from './asyncQuestions'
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
