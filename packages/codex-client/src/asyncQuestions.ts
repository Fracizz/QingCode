import { ASYNC_QUESTION_REPLY_END, ASYNC_QUESTION_REPLY_START, asyncQuestionId, parseAsyncQuestionReply, type AnsweredQuestion } from '../../protocol/src/asyncQuestions'
import { parseUserInputQuestions, type UserInputQuestion } from './userInput'
import type { ItemView } from './conversationState'

export { parseAsyncQuestionReply }

const FIELD_BYTES = 512
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

export function parseAsyncQuestions(itemId: string, value: unknown): UserInputQuestion[] {
  if (!Array.isArray(value)) return []
  return parseUserInputQuestions({
    questions: value.map((entry: unknown, index) => {
      if (!entry || typeof entry !== 'object' || !('title' in entry) || typeof entry.title !== 'string' || !entry.title.trim()) return null
      const options = 'options' in entry && Array.isArray(entry.options) ? entry.options : []
      return {
        id: asyncQuestionId(itemId, index),
        question: entry.title,
        isOther: true,
        options: [...new Set(options)].map((label) => ({ label })),
      }
    }),
  })
}

/**
 * Codex CLI 的异步答案随普通用户输入发送，问题标识由消息 ID 与题目位置组成。
 * https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/context-fragments/src/answered_question.rs
 */
export function asyncQuestionReply(questions: readonly UserInputQuestion[], answers: Record<string, string[]>): string {
  const replies: AnsweredQuestion[] = []
  for (const { id, question } of questions) {
    const answer = answers[id]?.join('\n').trim()
    if (!answer) continue
    const title = decoder.decode(encoder.encode(question).subarray(0, FIELD_BYTES), { stream: true }).replace(/[\r\n]/g, ' ')
    decoder.decode()
    replies.push({ questionItemId: id, question: title, answer })
  }
  if (!replies.length) return ''
  if (replies.some(({ questionItemId }) => encoder.encode(questionItemId).length > FIELD_BYTES)) return formatAsyncQuestionReplies(replies)
  return `${ASYNC_QUESTION_REPLY_START}\n${JSON.stringify(replies)}\n${ASYNC_QUESTION_REPLY_END}`
}

export function formatAsyncQuestionReplies(replies: readonly AnsweredQuestion[]): string {
  return replies.map(({ question, answer }) => `> ${question}\n\n${answer}`).join('\n\n')
}

export function displayAsyncQuestionReply(text: string): string {
  const replies = parseAsyncQuestionReply(text)
  return replies ? formatAsyncQuestionReplies(replies) : text
}

export function asyncQuestionAnswerState(items: readonly ItemView[], queue?: readonly { text: string }[]) {
  const answered = new Set<string>()
  const pending = new Set<string>()
  let asked: string[] = []
  for (const item of items) {
    if (item.kind === 'agent') {
      for (const { id } of item.asyncQuestions ?? []) asked.push(id)
      continue
    }
    if (item.kind !== 'user' || item.sendError) continue
    // 用户改发普通消息即跳过了此前未答的题，与目标机的待处理记录一致，不再显示答题卡。
    if (!item.answeredQuestions) {
      for (const id of asked) answered.add(id)
      asked = []
      continue
    }
    const ids = item.pending ? pending : answered
    for (const { questionItemId } of item.answeredQuestions) ids.add(questionItemId)
  }
  for (const { text } of queue ?? []) {
    for (const reply of parseAsyncQuestionReply(text) ?? []) pending.add(reply.questionItemId)
  }
  return { answered, pending }
}
