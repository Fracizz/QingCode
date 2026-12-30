// Codex 的异步答案通过普通用户消息回显，目标服务和客户端共用标识与解析规则。
export const ASYNC_QUESTION_REPLY_START = '<send_user_message_question_reply>'
export const ASYNC_QUESTION_REPLY_END = '</send_user_message_question_reply>'

type AnsweredQuestion = { questionItemId: string; question: string; answer: string }

export function encodeAsyncQuestionReply(replies: readonly AnsweredQuestion[]): string {
  return `${ASYNC_QUESTION_REPLY_START}\n${JSON.stringify(replies)}\n${ASYNC_QUESTION_REPLY_END}`
}

export function asyncQuestionId(itemId: string, index: number): string {
  return JSON.stringify(['request_user_input_async', itemId, index])
}

export function parseAsyncQuestionReply(text: string): AnsweredQuestion[] | null {
  const value = text.trim()
  if (!value.startsWith(ASYNC_QUESTION_REPLY_START) || !value.endsWith(ASYNC_QUESTION_REPLY_END)) return null
  try {
    const decoded: unknown = JSON.parse(value.slice(ASYNC_QUESTION_REPLY_START.length, -ASYNC_QUESTION_REPLY_END.length))
    const entries = Array.isArray(decoded) ? decoded : [decoded]
    const replies = entries.filter((entry: unknown): entry is AnsweredQuestion =>
      entry !== null && typeof entry === 'object' &&
      'questionItemId' in entry && typeof entry.questionItemId === 'string' && entry.questionItemId !== '' &&
      'question' in entry && typeof entry.question === 'string' &&
      'answer' in entry && typeof entry.answer === 'string' && entry.answer.trim() !== '',
    )
    return replies.length === entries.length && replies.length > 0 ? replies : null
  } catch {
    return null
  }
}

export type { AnsweredQuestion }
